# P1 — Modelo do relatório do ensaio da W5 (homologação, chave descartável)

> **Este arquivo é o MODELO e o roteiro**, escrito na fatia **W5.1** (22/11/2026). O relatório de verdade,
> `p1-relatorio-ensaio.md`, só é criado **depois** do ensaio real (fatia W5.3), copiando este modelo e preenchendo cada campo
> com a evidência observada. Ele é o goal da onda W5 (`docs/plan/implementation-waves.md`). Nenhum campo deste modelo vale como
> evidência.
>
> **Regras do ensaio:** só na pilha de homologação isolada (D-G0-12), sem dados reais, sem Serper e sem consulta paga; **nada em
> produção**; chave **descartável** (D15.7); W5 antes da G2, nunca as duas ao mesmo tempo na mesma pilha. Repositório público:
> no relatório, só rótulos, hashes e códigos; nada de host, IP, caminho real, nome de pessoa nem material de chave.
>
> **A captura do ensaio é SIMULADA, e isso é o esperado** (W5.2b, spec do P1 §5.7 e D15.8): o S-02 usa o modo SIMULATED do coletor,
> com dados sintéticos fixos ("Empresa de Ensaio"), e a captura e o relatório levam a marca persistente `provider: "SIMULATED"` /
> `simulated: true`, dentro do hash. A interface a mostra como "SIMULADA — ensaio" e a prévia traz o aviso `SIMULATED_EVIDENCE`. A
> trava `GMN_LINK_AUDIT_HOMOLOGATION=1` existe só no comando de coleta, no `export` e no web da pilha de homologação; **nunca em
> produção**, onde a captura simulada é recusada pelo `export` e não é finalizável.

## 0. Identificação

| Campo | Valor |
|---|---|
| Data(s) do ensaio | `<DATA>` |
| Quem conduziu (rótulos) | `<CUST-01 / CONF-01>` |
| Commit da `main` usado | `<COMMIT>` |
| Hash do artefato (`p1-sign-artifact.sha256`) | `<ARTIFACT_SHA256>` |
| Node da estação (`<NODE22> --version`) | `<v22.x.y>` |
| Estação de assinatura do ensaio (rótulo; o WSL do responsável é o desvio declarado D-03) | `<ESTACAO_DO_ENSAIO>` |
| Pilha de homologação (rótulo; criada pelo responsável, D-G0-12) | `<PILHA_HOMOLOGACAO>` |
| Auditoria do ensaio (`aud-<16 hex>`, gerada como no runbook do custodiante §6.1; o canal recusa outro formato) | `<AUDITORIA_DO_ENSAIO>` |
| `keyId` descartável (começa por `ensaio-`, prefixo reservado) | `<KEY_ID_ENSAIO>` |

## 1. Pré-condições

| # | Pré-condição | Situação | Evidência |
|---|---|---|---|
| PC-1 | Pilha de homologação isolada pronta, sem dados reais nem Serper, com as pastas da Fase 6 e o volume de manifestos `:ro` no web | `<SIM/NÃO>` | `<…>` |
| PC-2 | Fatias W5.2a (D15.6(d) e, para o S-16, o `close-key` sob `--permission` com a linha larga) e W5.2b (coleta SIMULADA, spec §5.7) na `main`. E a P9.5 (entrega dos manifestos pelo CI, PR #74) na `main`: o ensaio entrega pelo canal (S-11), e o desvio D-01 não se aplica (spec `docs/specs/ci-deploy-and-seal-delivery.md` §10.2, item 3) | `<SIM/NÃO>` | `<PR>` |
| PC-3 | Estação conforme o runbook do custodiante §1 (E1–E8), sem rede durante a assinatura; no ensaio, o WSL do responsável é aceito como desvio declarado (§5, D-03), nunca para a chave real | `<SIM/NÃO>` | linha da sessão no livro |
| PC-4 | Nenhum ensaio da G2 rodando na mesma pilha | `<SIM/NÃO>` | `<…>` |
| PC-5 | O web da pilha de homologação roda com `GMN_LINK_AUDIT_HOMOLOGATION=1` (exatamente `1`), exigido pelo S-12 e pelo S-13: sem a trava, a lista de chaves com a chave `ensaio-…` é recusada inteira e a evidência simulada bloqueia a finalização; **nunca em produção** (a `stack.yml` de produção não declara a variável, e isso é testado) | `<SIM/NÃO>` | `<rótulo da configuração da pilha>` |
| PC-6 | A imagem do Worker do commit implantado está no host (`gmn-worker:homologacao-<SHA40>`, carregada por todo deploy mesmo com o Worker em 0 réplicas), para a coleta do S-02 (runbook do deploy §8.5, passo 4) | `<SIM/NÃO>` | `<SHA40>`; id da imagem |
| PC-7 | O canal de entrega de homologação está pronto: os itens do runbook do deploy `deploy/hostinger/RUNBOOK-DEPLOY-PELO-CI.md` §8.1 (segredo `GMN_SEALS_SSH_KEY` do ambiente `homologacao`, receptor de manifestos e *wrapper* conferidos, usuário `gmn-hml-seals`, pasta de manifestos `gmn-hml-seals:10001 2750`, lista instalada = a do commit) | `<SIM/NÃO>` | linha do resumo do último deploy |

## 2. Verificação de entrada (nota 6 da R2.1, `docs/plan/implementation-waves.md`)

Antes do primeiro passo, e registrada aqui:

1. **Só auditorias criadas depois da R2.1** (PR #55, commit `8fa6e49` na `main`) existem na pilha. Listar as auditorias e a data
   de criação de cada uma.
2. **Nenhum `RUN_INTENT` aberto com resultado pendente sem `evidenceProvenance`.** Para cada auditoria da pilha:
   - ler a vista do livro com a sessão de um operador: `GET /api/link-audit/decisions/{auditId}`, campo `ledger.runs.open`
     (`null` = nenhuma operação de resultado aberta; senão `phase`, `runSeq`, `originKid`);
   - fase `A`: nada publicado ainda; anotar (o prazo do dono a aborta);
   - fase `B` ou `C`: abrir **só para leitura** `<GMN_LINK_AUDIT_RESULTS_DIR>/<auditId>/s<runSeq com 4 dígitos>.json` e conferir
     que o campo `evidenceProvenance` existe. Ausente ⇒ **parar**: é pendente legada. Destino pela nota 6: descartar os dados
     daquela auditoria na homologação (pastas de resultados, recibos e livro), com registro, ou a quarentena administrativa
     quando existir (hoje 403). Nunca alterar, re-selar nem "completar" um resultado selado.

| auditId | criada em | depois da R2.1? | `ledger.runs.open` | fase | `evidenceProvenance` no pendente | resultado |
|---|---|---|---|---|---|---|
| `<AUDITORIA_DO_ENSAIO>` | `<DATA>` | `<SIM>` | `<null>` | — | — | `<OK>` |

## 3. Roteiro e evidências

Cada passo: o comando ou a ação (só com marcadores), o resultado observado e a evidência (código de saída, código da resposta,
hash, campo da vista). Um passo que falha para o ensaio; a falha e a correção ficam registradas.

| # | Passo | Comando / ação (referência) | Esperado | Observado | Evidência |
|---|---|---|---|---|---|
| S-01 | Auditoria nova na pilha, inscrita no livro (`ENROLL`) | **antes**, no host: a pasta `<AUDITORIA_DO_ENSAIO>` criada vazia na pasta de evidências da pilha, `10001:10001` `0700`, recusada se já existir; **depois**, interface ou `POST …/decisions/{auditId}/ledger` com `{"action":"ENROLL"}` (runbook do deploy `deploy/hostinger/RUNBOOK-DEPLOY-PELO-CI.md` §8.5, passos 1 a 3) | `stat` da pasta = `10001:10001 700`; inscrita, vazia. Sem a pasta (o web a monta só para leitura e não a cria), a resposta é `AUDIT_NOT_FOUND`; a pasta vazia é aceita como `INCOMPLETE` | `<…>` | `<…>` |
| S-02 | Coleta SIMULADA, sem Serper e sem rede, com hash `--json` registrado em canal separado | no host da homologação, que não tem clone nem Node: a imagem do Worker do commit implantado, só com o script do **mesmo** commit montado `:ro` (runbook do deploy §8.5, passo 4): `docker run --rm --pull never --network none --read-only --tmpfs /tmp --cap-drop ALL -u 10001:10001 -e HOME=/tmp -e GMN_LINK_AUDIT_HOMOLOGATION=1 -v <KIT>/scripts:/app/scripts:ro -v <PASTA_DE_EVIDENCIAS_DA_PILHA_NO_HOST>:/evidence --entrypoint node gmn-worker:homologacao-<SHA40> --import tsx scripts/link-audit-collect.ts --simulated --audit <AUDITORIA_DO_ENSAIO> --operator <E-MAIL_DO_OPERADOR> --evidence-dir /evidence --json` (spec §5.7; sem `--link`, `--name`, `--city` nem `--uf`: a empresa é a sintética fixa) | `sha256sum` do script no host = `git show <SHA40>:scripts/link-audit-collect.ts \| sha256sum` na estação; saída 0; `--json` = UM objeto com `source.provider: "SIMULATED"` e `source.simulated: true`; `audit-mode.json`, `c0001.capture.json` (com `simulated: true`) e `c0001.report-r0001.json` no layout versionado, na pasta do S-01, todos `-r--r--r--` de `10001:10001`; `source.capture.sha256` anotado em canal separado. Sem a trava, o mesmo comando sai 3 e não grava nada | `<…>` | `<HASH_DO_COLETOR>`; `<SHA256_DO_SCRIPT>` |
| S-03 | Export da captura SIMULADA | `GMN_LINK_AUDIT_HOMOLOGATION=1 npm run link-audit:seal -- export --evidence-dir <COPIA_DAS_EVIDENCIAS> --audit <AUDITORIA_DO_ENSAIO> --collector-hash c0001=<HASH_DO_COLETOR> --max-gap-hours 24 --seals-dir <COPIA_DOS_MANIFESTOS> --out <FORA_DO_PROJETO>/<PACOTE>.json --simulated` (runbook do conferente §2, quadro do ensaio) | saída 0; a saída começa com "ATENÇÃO: SIMULADA — ensaio"; `attestable: true`; checks como na tabela do conferente; `packageSha256`. Controle negativo (recomendado, antes): o mesmo comando sem `--simulated`, ou sem a trava, sai 3 com `EXPORT_SIMULATED_CAPTURE` e não grava o `--out` | `<…>` | `<PACKAGE_SHA256>` |
| S-04 | Conferência e dossiê A congelado | runbook do conferente §3–§4 | dossiê A com hash; o pacote traz `"simulated": true` (dentro do `packageSha256`) e o dossiê o registra como pacote SIMULADO do ensaio; verificações humanas marcadas **ENSAIO** (sem Serper nem painel real: o `PASS` registra o roteiro, não uma conferência real) | `<…>` | `<SHA256_DO_DOSSIE_A>` |
| S-05 | Aceite de risco de ensaio e `approval.json` | modelo do dossiê §3; conferente §4 | `approvedBy` = `CUST-01`; `riskAcceptance` com o hash do aceite de ensaio; `packageSha256` = o do pacote SIMULADO (com a marca); o aceite de ensaio cita que o `sign` vai rodar com `--simulated` | `<…>` | `<SHA256_DO_ACEITE>` |
| S-06 | Chave descartável gerada e cifrada, com id `ensaio-…` | runbook do custodiante §4.3 | arquivo `0600` em pasta `0700`; pública anotada; `<KEY_ID_ENSAIO>` começa por `ensaio-` (o `sign --simulated` só aceita esse prefixo, e o `sign` real o recusa) | `<…>` | `<KEY_ID_ENSAIO>:<PUBLICA>` |
| S-07 | Perfil do KDF conferido | runbook do custodiante §4.4 (`asn1parse` filtrado) | PBES2, PBKDF2, `INTEGER :0927C0` ou maior (≥ 600 000 iterações), hmacWithSHA256, aes-256-cbc; `id-scrypt` = não usar a chave (runbook §4.1, A-01) (colar só as linhas de OID e INTEGER; se a forma divergir da tabela do runbook, registrar e corrigir o runbook) | `<…>` | `<linhas>` |
| S-08 | Lista de chaves da homologação com a chave do ensaio `active` e deploy da homologação | PR **só da lista** `link-audit-seals/homologacao/trust-keys.txt`, merge e deploy pelo workflow (runbook do deploy §8.2, passo 1; `onda6c-runbook-chaves.md` §4) | `<KEY_ID_ENSAIO>:<PUBLICA>:active` na pilha, com o sha256 da lista instalada no resumo do deploy = o do arquivo do commit (aceita só porque o web tem a trava, PC-5; em produção, uma lista com id `ensaio-` é recusada inteira) | `<…>` | `<run_id>`; `<SHA256_DA_LISTA>` |
| S-09 | Artefato conferido | custodiante §2 (`namei -m`, `stat`, `sha256sum -c`) | `link-audit-sign.cjs: OK`; `444`; nenhuma pasta com escrita de terceiros | `<…>` | `<…>` |
| S-10 | `sign` pelo artefato, sem rede, **com `--simulated`** | custodiante §3 (linha exata, mais `--simulated` no fim das opções do `sign`; quadro do ensaio no §3) | a tela da confirmação mostra "ATENÇÃO: SIMULADA — ensaio" antes da digitação; saída 0; recibo `{"ok":true…}` com `seq` 1, `roleException: true`, `requiresLaterReview: true`, `artifactSha256` = o conferido. Controle negativo (recomendado, antes): a mesma linha sem `--simulated` sai 3 com `SIGN_KEY_MODE_MISMATCH` (trava da chave `ensaio-…`); sem `--simulated` e com um `--key-id` sem o prefixo, sai 3 com `SIGN_SIMULATED_PACKAGE` (trava do pacote). Nenhum dos dois pede a confirmação nem a frase | `<…>` | `<SEAL_SHA256>` |
| S-11 | Entrega **pelo canal do CI** na homologação (P9.5) | runbook do deploy §8.2, passos 2 a 5; runbook do custodiante §6.2 | PR só com `link-audit-seals/homologacao/seals/<AUDITORIA_DO_ENSAIO>/seal-0001.json`, os bytes exatos saídos da estação; check `seals (append-only, v2)` verde; merge; `seals-verify` com `["homologacao"]` em "ambientes a entregar"; `seals-deliver` aprovado no ambiente `homologacao`; resumo com `WRITTEN`; sha256 do resumo = o do livro; linhas da verificação e da entrega no livro (`p1-livro-de-manifestos.md` §2.1). Nenhuma cópia manual na pasta de manifestos | `<…>` | `<run_id>`; `<SHA256 no resumo e no livro>` |
| S-12 | Verificador `v2` no servidor (exige PC-5) | prévia: `GET /api/link-audit/scoring/{auditId}`, proveniência e bloqueios | status `AUTHENTICATED` (lista da pilha, `[2]`); bloqueio `SIMULATED_EVIDENCE` com severidade `WARNING` ("SIMULADA — ensaio"). Se vier `BLOCKING`, o web está sem a trava: parar e corrigir a PC-5 | `<…>` | `<…>` |
| S-13 | Finalização (exige PC-5) | interface (I5) ou `POST /api/link-audit/scoring/{auditId}/finalize` com `{expectedHead, expectedInputSha256}` da prévia | resultado gravado (o mapeador real dá INCONCLUSIVO, D-G0-10). Sem a trava no web, a resposta correta é `NOT_FINALIZABLE` com `SIMULATED_EVIDENCE` `BLOCKING` (é o comportamento de produção) | `<…>` | `<runSeq>` |
| S-14 | Resultado confirmado pelo livro (`RUN_CONFIRMED`) | `GET /api/link-audit/scoring/{auditId}/results` e `GET /api/link-audit/decisions/{auditId}` | leitura pelo livro (`confirmation: "LEDGER"`), o resultado entre os **confirmados** e nenhum pendente (na leitura pelo livro, confirmado = hash conferido contra o `RUN_CONFIRMED`, `src/lib/link-audit-scoring-runs/results.ts:493`) e `ledger.runs.open: null` | `<…>` | `<…>` |
| S-15 | Proveniência gravada no resultado (R2.1) | leitura só do arquivo `s<runSeq>.json` do resultado | `evidenceProvenance` = `{headSeq: 1, headSealSha256: <SEAL_SHA256>, keyIds: [<KEY_ID_ENSAIO>]}` | `<…>` | `<…>` |
| S-16 | (opcional, só com a W5.2) `close-key` pelo artefato com a linha larga, usando uma segunda chave descartável `S` | custodiante §9 | fecho gravado em `_closures/<R>.json`, entregue como no S-11; `<R>:<pública>:retired:<closureSha256>` fixado na pilha; prévia continua `AUTHENTICATED` | `<…>` | `<CLOSURE_SHA256>` |
| S-17 | Destruição da(s) chave(s) do ensaio | custodiante §10 | `revoked` na lista da pilha; arquivo e frase destruídos; linha no livro | `<…>` | `<data, método>` |

## 4. Atestações

| # | Atestação | SIM/NÃO | Evidência |
|---|---|---|---|
| AT-W5-01 | Nada em produção: nenhum deploy, secret, lista de chaves, volume ou dado de produção foi tocado | `<…>` | `<…>` |
| AT-W5-02 | A chave do ensaio foi destruída e o fato está registrado no livro (data, método, estado `revoked` na pilha) | `<…>` | `<…>` |
| AT-W5-03 | O fluxo `export` → aprovação → `sign` → entrega → verificador `v2` `AUTHENTICATED` → resultado confirmado com `RUN_CONFIRMED` foi observado de ponta a ponta (S-03 a S-14), com a entrega pelo canal do CI (S-11) | `<…>` | `<…>` |
| AT-W5-04 | Verificação de entrada da nota 6 da R2.1 feita e registrada (§2) | `<…>` | `<…>` |
| AT-W5-05 | Conferido e assinado sempre os mesmos bytes (nenhum reexport depois da conferência) | `<…>` | `<…>` |
| AT-W5-06 | Nenhuma consulta paga e nenhum dado real usado | `<…>` | `<…>` |
| AT-W5-07 | O manifesto chegou ao host da homologação só pelo canal do CI (S-11: `WRITTEN` no resumo, sha256 igual ao do livro), sem nenhuma cópia manual na pasta de manifestos (D-01 não aplicável) | `<…>` | `<…>` |
| AT-W5-08 | A captura do ensaio é SIMULADA, com a marca persistente (`simulated: true` / `SIMULATED`) vista no `--json` do S-02, no pacote (S-04), na tela da confirmação do `sign` (S-10), na interface ("SIMULADA — ensaio") e no aviso da prévia (S-12); a trava `GMN_LINK_AUDIT_HOMOLOGATION=1` só existiu no comando de coleta, no `export` e no web da homologação, nunca em produção | `<…>` | `<…>` |

## 5. Desvios, incidentes e correções do runbook

| # | O que divergiu do roteiro | Impacto | Correção (runbook, código ou decisão) |
|---|---|---|---|
| D-01 | **Não aplicável** desde a P9.5 (PR #74). Era o desvio previsto da D15.5 (entrega manual do manifesto na homologação, decisão do manager sob a delegação D15, 22/11/2026), que só valia se o ensaio rodasse antes da P9.5 (spec `ci-deploy-and-seal-delivery.md` §10.2, item 3) | nenhum: o ensaio entrega pelo canal (S-11) | os passos 6 a 9 do runbook do deploy §8.2 (idempotência `ALREADY_PRESENT`, recusa `E_EXISTS_DIFFERENT` e recusa do manifesto não assinado: P9-O06) continuam na G2, critério de entrada da produção; nunca há entrega manual em produção |
| D-02 | **Esperado, declarado (D15.8):** a captura é SIMULADA (dados sintéticos, sem Serper, sem autorização de coleta nem painel de créditos) | o S-02 não exercita o Serper, a autorização nem o painel; as verificações humanas correspondentes ficam marcadas **ENSAIO** (S-04) | a coleta real é a W6 (D16), atestada com a chave real na cerimônia; em produção a captura simulada é recusada pelo `export` e não é finalizável |
| D-03 | **Desvio declarado da D15.3 (só no ensaio; decisão do responsável, 09/12/2026):** a estação de assinatura do ensaio pode ser o WSL do responsável, não uma estação Linux dedicada. Condições: pasta própria fora do repositório e fora de `/tmp`, `/var/tmp` e `/dev/shm` (E4, E8), Node 22 por caminho absoluto (E3), rede desligada durante a assinatura (E2), e o resto do runbook do custodiante §1 conferido e registrado no livro | a estação do ensaio divide a máquina com o uso diário: o isolamento da D15.3 não é ensaiado aqui; a chave é descartável (`ensaio-…`) e é destruída no S-17 | **nunca** para a chave real: a cerimônia da W6 usa a estação dedicada da D15.3 (runbook do custodiante §1) |
| A-01 | **Achado do ensaio (09/12/2026), corrigido no runbook antes de gerar a chave:** o perfil scrypt N = 2^17, r = 8, p = 1 do runbook do custodiante §4.1 (D15.4) falhou no `openssl pkcs8` do OpenSSL 3 (`memory limit exceeded`: pede cerca de 128 MiB, e o limite padrão do scrypt no OpenSSL é de 32 MiB). O `sign` decifra pelo mesmo OpenSSL com o limite padrão (`createPrivateKey`), então também não abriria a chave | nenhum na segurança: a chave do ensaio foi gerada com PBES2 + PBKDF2-HMAC-SHA256, 600 000 iterações, AES-256-CBC (perfil conferido no S-07) | runbook do custodiante §4.1, §4.3 e §4.4: o perfil obrigatório passa a ser o PBKDF2 (`MIN_PBKDF2_ITERATIONS`); o scrypt fica como "não usar"; o código do `sign` não muda |
| A-02 | **Achado do ensaio (18/12/2026), corrigido aqui e no runbook:** o roteiro esperava `SIGN_SIMULATED_PACKAGE` no controle negativo do S-10, mas com uma chave `ensaio-…` a trava da chave recusa antes, com `SIGN_KEY_MODE_MISMATCH` | nenhum: as duas recusas saem com 3, antes da confirmação e da frase; a spec do P1 §5.7, o código e os testes já diziam isso | S-10 deste modelo e quadro do ensaio no runbook do custodiante §3; o código não muda |
| A-03 | **Achado do ensaio (18/12/2026), corrigido no runbook:** no caso A do §3.2, o `chmod 0444` antes do `rm` fazia o `rm` parar e pedir confirmação no terminal | baixo: o recibo ficava com dois nomes até a resposta | runbook do custodiante §3.2: `ln`, `rm` e só então `chmod 0444` no recibo |
| D-04 | **Incidente do ensaio (18/12/2026):** a frase da primeira chave descartável (`ensaio-w5-20261209`) se perdeu antes de qualquer assinatura | nenhum manifesto foi assinado com ela; foi preciso outra chave (`ensaio-w5-20261218`), lista nova (PR #87), outro deploy da homologação e nova aprovação do mesmo pacote | a perdida fica `revoked` na lista (o item não sai); runbook do custodiante §4.3: conferir a frase pelo papel antes de registrar a pública |
| D-05 | **Desvio declarado (só no ensaio, 18/12/2026):** a frase da segunda chave foi sorteada na estação, sem rede, por script (7 blocos de 4 letras, `/dev/urandom`, cerca de 86 bits), não por diceware com dados físicos (D15.4) | baixo: a chave é descartável | **nunca** para a chave real: diceware com dados físicos (runbook do custodiante §4.1) |

## 6. Conclusão

`<APROVADO / REPROVADO>`, por `<quem>` em `<data>`. Com o relatório aprovado e a chave do ensaio destruída, a homologação fica
livre para a G2 (com auditorias novas) e a W6 pode seguir para a cerimônia da chave real pelo responsável (D15.7, D16). A trava
`GMN_LINK_AUDIT_HOMOLOGATION=1` **continua** no web da homologação: ela vem da sobreposição `stack-hml.yml`, e o receptor de deploy a
exige em homologação (PD-08, `src/lib/deploy-receiver/postdeploy.ts`); sem ela, o deploy de homologação recusa com
`E_POSTDEPLOY_CHECK PD-08`. Em produção a mesma verificação recusa a variável. Depois do ensaio, a chave `ensaio-…` fica `revoked`
na lista da homologação (S-17).
