import { ReceiverError } from './codes';
import { inspectService, QUERY_TIMEOUT_MS, runningTasks, taskImageId, type RunningTask, type ServiceInfo } from './docker';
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
 * `stack deploy` (relógio monotônico), e cada consulta ao Docker nesse trecho tem prazo ≤ o que resta. Com o `stack deploy` (até 10 min) e as
 * verificações PD-xx (consultas de até 60 s), o receptor sempre responde uma linha do conjunto fechado bem dentro do job de 60 min.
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

/** A referência de imagem do serviço é a tag nova (com ou sem o digest que o Docker pode acrescentar). */
export const isImageRef = (image: string, ref: string): boolean => image === ref || image.startsWith(`${ref}@sha256:`);

/** Um serviço como estava ANTES de qualquer carga (ou `null`) e a tag nova que o deploy vai usar nele. */
export interface RedeployTarget {
  readonly service: ServiceInfo | null;
  readonly ref: string;
}

/** Tarefa que de fato roda a tag nova: `CurrentState` Running E a ref da tarefa é a tag nova (revisão do PR #82, item 2). */
const runsRef = (task: RunningTask, ref: string): boolean => RUNNING_STATE.test(task.CurrentState) && isImageRef(task.Image, ref);

/**
 * Achado de 27/11/2026 (redeploy do mesmo commit) e revisão do PR #82 (item 1): o build das imagens não é reprodutível, então o mesmo commit traz
 * OUTRA imagem sob a MESMA tag `<ambiente>-<sha40>`. O `stack deploy --resolve-image never` veria a especificação idêntica e o Swarm não
 * atualizaria nada; pior, se o `docker load` já tivesse rodado, a tag local apontaria para a imagem nova enquanto a tarefa roda a antiga, e um
 * reinício posterior da tarefa subiria a nova sem PD-01..PD-08. Por isso a decisão vem ANTES de qualquer carga: para o web e o Worker que já
 * existem com a tag nova, cada tarefa Running nessa ref, com contêiner, tem de rodar a imagem do PACOTE (`isBundleImage`, pelo `manifest.json`
 * e pela listagem, sem carregar nada); senão `E_SAME_COMMIT_REDEPLOY`, sem tocar em tag. Tarefa em transição, sem contêiner ou em outra ref não
 * conta. Falha de consulta ⇒ `E_INTERNAL`.
 */
export async function refuseSameCommitRedeploy(targets: readonly RedeployTarget[], isBundleImage: (ref: string, imageId: string) => boolean, deps: ReceiverDeps): Promise<void> {
  for (const { service, ref } of targets) {
    if (service === null || !isImageRef(service.Spec.TaskTemplate.ContainerSpec.Image, ref)) continue;
    const tasks = (await runningTasks(service.Spec.Name, 'E_INTERNAL', deps)).filter((task) => runsRef(task, ref));
    for (const task of tasks) {
      const running = await taskImageId(task.ID, 'E_INTERNAL', deps);
      if (running !== null && !isBundleImage(ref, running)) throw new ReceiverError('E_SAME_COMMIT_REDEPLOY', null, `${service.Spec.Name} already runs this tag with an image that is not the bundle's`);
    }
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
