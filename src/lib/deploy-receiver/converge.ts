import { ReceiverError } from './codes';
import { allTasks, inspectService, QUERY_TIMEOUT_MS, runningTasks, taskImageId, type RunningTask, type ServiceInfo } from './docker';
import type { Clock, ReceiverDeps } from './ports';

/*
 * P9.3a — passo 12 do `deploy` (spec §5.6): dentro do orçamento da fase pós-deploy, a atualização do web termina `completed` e as tarefas rodam a imagem nova. Se ela
 * terminar `rollback_*` (o `failure_action: rollback` do `stack.yml`), `E_ROLLED_BACK`; se o prazo vencer, `E_CONVERGE_TIMEOUT`. O receptor NUNCA
 * faz rollback por conta própria (R6-09).
 *
 * Revisão do PR #70 (item 4):
 *  - a fotografia de ANTES do `stack deploy` guarda a especificação do web e o `UpdateStatus.StartedAt`. Se o deploy MUDOU a especificação, só
 *    vale a atualização começada por ELE (outro `StartedAt`) num estado terminal `completed`; `updating`, `paused` ou um `completed`/
 *    `rollback_completed` antigo nunca valem. Especificação igual (o mesmo commit de novo) ou serviço criado agora: não há atualização a
 *    esperar, valem as tarefas;
 *  - "as tarefas rodam a imagem nova" é conferido pela identidade EFETIVA: o id da imagem do contêiner de cada tarefa em execução tem de ser o
 *    id carregado no passo 9 (não só a tag).
 *
 * Revisão do PR #82 (item 4): a convergência do web e a espera do redis (postdeploy.ts) dividem UM orçamento de 12 min contado do fim do
 * `stack deploy` (relógio monotônico), e cada consulta ao Docker nesse trecho tem prazo ≤ o que resta. O pior caso ESTIMADO do receptor
 * inteiro é `deployWorstCaseMs` (deploy.ts: soma dos prazos de cada filho; 96,5 min com `MAX_WORKER_REPLICAS` = 4), e o passo "Receptor -
 * deploy" do `deploy.yml` tem esse valor + 5 min, arredondado para cima (conferido em `tests/deploy-workflow.test.ts`). Os prazos dos filhos
 * são estimativas, não medições (runbook §2: medir o docker load com cache frio).
 */

/** Orçamento ÚNICO da fase depois do `stack deploy`: convergência do web + espera do redis. */
export const POST_DEPLOY_BUDGET_MS = 12 * 60_000;
export const CONVERGE_POLL_MS = 5_000;

/** Prazo monotônico de uma fase: quanto resta (≥ 0). */
export interface Deadline {
  remainingMs(): number;
}

export function deadlineIn(clock: Pick<Clock, 'monotonicMs'>, budgetMs: number): Deadline {
  const end = clock.monotonicMs() + budgetMs;
  return { remainingMs: () => Math.max(0, end - clock.monotonicMs()) };
}

/** O prazo de uma consulta dentro da fase: 60 s, ou o que resta do orçamento se for menos (calculado na hora de cada consulta). */
export const queryTimeoutWithin = (deadline: Deadline): (() => number) => () => Math.min(QUERY_TIMEOUT_MS, deadline.remainingMs());
const ROLLBACK_STATE = /^rollback_/;
const COMPLETED_STATE = 'completed';
const RUNNING_STATE = /^Running\b/;

/** O web antes do `stack deploy`: se existia, a especificação serializada e o início da última atualização. */
export interface ServiceSnapshot {
  readonly existed: boolean;
  readonly specJson: string | null;
  readonly startedAt: string | null;
}

export const snapshotOf = (service: ServiceInfo | null): ServiceSnapshot => ({
  existed: service !== null,
  specJson: service?.specJson ?? null,
  startedAt: service?.UpdateStatus?.StartedAt ?? null,
});

const DOCKER_HUB_DOMAINS: readonly string[] = ['docker.io/', 'index.docker.io/'];
const OFFICIAL_NAMESPACE = 'library/';

/**
 * A forma canônica de uma referência de imagem local (revisão do PR #82, rodada 5): sem o digest (`@sha256:…`, que o Docker pode acrescentar),
 * sem o domínio do Docker Hub (`docker.io/` ou `index.docker.io/`) e, então, sem `library/`. Para o Docker, `gmn-web:<tag>`,
 * `library/gmn-web:<tag>` e `docker.io/library/gmn-web:<tag>@sha256:…` são a MESMA tag local; um outro registro continua outra referência.
 */
export function normalizeImageRef(image: string): string {
  const at = image.indexOf('@');
  let ref = at === -1 ? image : image.slice(0, at);
  const hub = DOCKER_HUB_DOMAINS.find((domain) => ref.startsWith(domain));
  if (hub !== undefined) ref = ref.slice(hub.length);
  return ref.startsWith(OFFICIAL_NAMESPACE) ? ref.slice(OFFICIAL_NAMESPACE.length) : ref;
}

/** A referência `image` é a tag `ref`, comparadas na forma canônica (`normalizeImageRef`). */
export const isImageRef = (image: string, ref: string): boolean => normalizeImageRef(image) === normalizeImageRef(ref);
const isAnyImageRef = (image: string, refs: readonly string[]): boolean => refs.some((ref) => isImageRef(image, ref));

/** Estados TERMINAIS de uma tarefa do Swarm; qualquer outro (inclusive um desconhecido) conta como tarefa viva ou em transição. */
const TERMINAL_TASK_STATES: ReadonlySet<string> = new Set(['complete', 'shutdown', 'failed', 'rejected', 'orphaned', 'remove']);
const taskState = (task: RunningTask): string => (task.CurrentState.trim().split(/\s+/)[0] ?? '').toLowerCase();
const isLiveTask = (task: RunningTask): boolean => !TERMINAL_TASK_STATES.has(taskState(task));

/** Réplica de pé AGORA: `CurrentState` Running e `DesiredState` Running (Starting, Failed com desired Running etc. não contam; rodada 5). */
export const isRunningReplica = (task: RunningTask): boolean => RUNNING_STATE.test(task.CurrentState) && task.DesiredState.trim().toLowerCase() === 'running';

/** Tarefa que de fato roda a tag nova: `CurrentState` Running E a ref da tarefa é a tag nova (revisão do PR #82, item 2). */
const runsRef = (task: RunningTask, ref: string): boolean => RUNNING_STATE.test(task.CurrentState) && isImageRef(task.Image, ref);

/**
 * Achado de 27/11/2026 (redeploy do mesmo commit), revisão do PR #82 (rodadas 4 e 5): o build das imagens não é reprodutível, então o mesmo
 * commit traz OUTRA imagem sob a MESMA tag `<ambiente>-<sha40>`; o `stack deploy --resolve-image never` veria a especificação idêntica e o
 * Swarm não atualizaria nada, e um `docker load` já feito deixaria a tag local apontando para uma imagem que um reinício de tarefa subiria sem
 * PD-01..PD-08. O `docker load` move as DUAS tags do pacote (`refs`: web e Worker) de uma vez, qualquer que seja o serviço que as usa.
 * Regra incondicional, sem comparar ids de imagem, logo depois do passo 8 e antes de qualquer efeito do passo 9: para CADA serviço que existe
 * (web e Worker), `E_SAME_COMMIT_REDEPLOY` se
 *  (a) a imagem da SPEC do serviço é QUALQUER uma das `refs`, ou
 *  (b) alguma tarefa com estado atual NÃO terminal (consulta sem filtro de desired-state: new, pending, assigned, accepted, preparing, ready,
 *      starting, running, ou um estado desconhecido) roda QUALQUER uma das `refs`,
 * comparando na forma canônica (`normalizeImageRef`: sem `docker.io/`, `library/` e `@sha256:…`). Tag já em uso ou em transição = commit novo
 * obrigatório. Falha de consulta ou saída malformada (inclusive `Image` vazia) ⇒ `E_INTERNAL`.
 */
export async function refuseSameCommitRedeploy(services: ReadonlyArray<ServiceInfo | null>, refs: readonly string[], deps: ReceiverDeps): Promise<void> {
  for (const service of services) {
    if (service === null) continue;
    const refuse = (why: string): ReceiverError => new ReceiverError('E_SAME_COMMIT_REDEPLOY', null, `${service.Spec.Name} ${why}`);
    if (isAnyImageRef(service.Spec.TaskTemplate.ContainerSpec.Image, refs)) throw refuse("spec already uses one of this commit's tags");
    const tasks = await allTasks(service.Spec.Name, 'E_INTERNAL', deps);
    if (tasks.some((task) => isLiveTask(task) && isAnyImageRef(task.Image, refs))) throw refuse("has a non-terminal task on one of this commit's tags");
  }
}

/** Todas as tarefas em execução do serviço rodam a tag nova E a imagem de id `imageId` (pelo contêiner); `false` se ainda não há tarefa. */
export async function tasksRunImage(serviceName: string, ref: string, imageId: string, deps: ReceiverDeps, timeout: () => number): Promise<boolean> {
  const tasks = await runningTasks(serviceName, 'E_CONVERGE_TIMEOUT', deps, timeout);
  if (tasks.length === 0 || !tasks.every((task) => runsRef(task, ref))) return false;
  for (const task of tasks) if ((await taskImageId(task.ID, 'E_CONVERGE_TIMEOUT', deps, timeout)) !== imageId) return false;
  return true;
}

type PollVerdict = 'converged' | 'rolled_back' | 'waiting';

interface Expectation {
  readonly serviceName: string;
  readonly ref: string;
  readonly imageId: string;
  readonly before: ServiceSnapshot;
}

/** `true` se o `stack deploy` mudou a especificação do web (então uma atualização nova tem de terminar `completed`). */
const specChanged = (before: ServiceSnapshot, after: ServiceInfo): boolean => before.existed && before.specJson !== after.specJson;

async function pollOnce(expect: Expectation, deps: ReceiverDeps, timeout: () => number): Promise<PollVerdict> {
  const service = await inspectService(expect.serviceName, 'E_CONVERGE_TIMEOUT', deps, timeout);
  if (service === null) return 'waiting';
  const status = service.UpdateStatus ?? null;
  const isNewUpdate = status !== null && (status.StartedAt ?? null) !== expect.before.startedAt;
  if (isNewUpdate && ROLLBACK_STATE.test(status.State)) return 'rolled_back';
  const needsUpdate = specChanged(expect.before, service);
  if ((needsUpdate && !isNewUpdate) || (isNewUpdate && status.State !== COMPLETED_STATE)) return 'waiting';
  return (await tasksRunImage(expect.serviceName, expect.ref, expect.imageId, deps, timeout)) ? 'converged' : 'waiting';
}

/**
 * Espera a convergência do web dentro de `deadline` (o orçamento da fase pós-deploy); lança `E_ROLLED_BACK` ou `E_CONVERGE_TIMEOUT`. Falha
 * passageira de consulta só é registrada. O relógio é conferido antes de cada consulta.
 */
export async function waitForConvergence(serviceName: string, ref: string, imageId: string, before: ServiceSnapshot, deadline: Deadline, deps: ReceiverDeps): Promise<void> {
  const expect: Expectation = { serviceName, ref, imageId, before };
  const timeout = queryTimeoutWithin(deadline);
  while (deadline.remainingMs() > 0) {
    await deps.clock.sleep(Math.min(CONVERGE_POLL_MS, deadline.remainingMs()));
    if (deadline.remainingMs() <= 0) break;
    let verdict: PollVerdict = 'waiting';
    try {
      verdict = await pollOnce(expect, deps, timeout);
    } catch (error) {
      deps.log.write('converge.query_failed', { note: error instanceof ReceiverError ? error.logNote : 'unexpected' });
    }
    if (verdict === 'rolled_back') throw new ReceiverError('E_ROLLED_BACK', null, 'swarm rolled the web service back');
    if (verdict === 'converged') {
      deps.log.write('converge.done');
      return;
    }
  }
  throw new ReceiverError('E_CONVERGE_TIMEOUT', null, 'web service did not converge within the post-deploy budget');
}
