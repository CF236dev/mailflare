# Migração do mailflare do Cloudflare Workers para o GCP (esboço)

Estado em 24/12/2026. Só texto. Nada foi criado em produção. Projeto único: `ntask-prod-cf236`. Decisão do Valdiram de 07/12/2026: o mailflare migra já para o GCP. O detalhe da conta 1 está no issue 97 do nTask-coordenacao (comentários de 24/12 às 01:58).

## O que o código já tem
- Modo Node (`MAILFLARE_RUNTIME=node`): `Dockerfile`, servidor único (web, JMAP, fila, tempo real, agendador) e listener SMTP próprio (`server/index.ts`, `docs/self-hosting.md`). O Worker não precisa ser reescrito.
- Banco PostgreSQL por `DATABASE_URL`. As migrações rodam na partida (`docs/databases.md`). Com o schema em dia, a partida só lê: ver "Schema próprio e papéis".
- Blobs por `S3_*` ou `B2_*` (`src/lib/storage/b2-config.ts`). Para o GCS, o endpoint de interoperabilidade com chave HMAC. Não medi se o `B2Bucket` aceita `storage.googleapis.com`. É o primeiro teste.

## Desenho
1. Cloud Run, um serviço, mínimo de 1 instância (fila e agendador vivem no processo), timeout longo para o WebSocket.
2. Entrada SMTP (porta 25): Cloud Run não aceita. VM pequena no Compute Engine, IP externo fixo, só o listener, entregando ao serviço por `/api/inbound` assinado (`INBOUND_WEBHOOK_SECRET`). O MX aponta para a VM.
3. Envio: Resend no beta, com a chave de cada Cartório enviada em cada envio (`/mnt/project-files/mailflare/desenho-chave-resend-por-caixa.md`). Postal (MIT, servidor próprio) depois do beta, com a porta 25 de saída liberada pelo Google.
4. Banco: schema próprio no `ntask-sql-prod`, papel `mailflare_app` sem DELETE, GRANT pelo rito do Banco.
5. Blobs: um bucket do GCS por Cartório, sem exceção (decisão do Valdiram de 26/12/2026). Mais um bucket do sistema, sem e-mail nenhum. Ver "Um bucket por Cartório".
6. Segredos no Secret Manager, nomes `ntask-mailflare-prod-*`. Só os nomes entram em arquivo.
7. Build: Cloud Build por merge na `main`, imagem com tag `{sha}`, nunca `latest`.
8. Agendador interno para os jobs de 5 minutos e diário. Sem Cloud Scheduler.

## Isolamento por Cartório
O mailflare não conhece Cartório. O isolamento é por usuário, caixa e domínio (`src/lib/mailboxes/access.ts`). Um domínio e um usuário de serviço por Cartório. A chave JMAP fica só no MailCart, ligada ao `organization_id` do token do IdP. O `/api/seed` fica desligado em produção. Nenhuma caixa nasce sem ação do Cartório. Teste de isolamento entre dois domínios, com mutação do código, antes de ligar qualquer Cartório.

## Limite de taxa do JMAP
No modo Node o JMAP tem dois limites por minuto, ligados por padrão: 300 pedidos por chave de API (`JMAP_RATE_LIMIT_PER_MINUTE`) e 6000 por endereço do cliente (`JMAP_CLIENT_RATE_LIMIT_PER_MINUTE`), este contado antes de a chave ser conferida. Zero desliga. Valor inválido mantém o padrão. Quem estoura recebe 429 com `Retry-After: 60`. O MailCart chega de um endereço só, então o limite por endereço soma todas as caixas dele. O contador vive na memória do processo: com mais de uma instância do Cloud Run, cada uma conta a sua.

Carga local: `npm run db:bundle && node scripts/jmap-load-check.mjs [cartórios] [leituras] [envios]`. O servidor roda dentro do processo, com SQLite temporário e o Resend trocado por um dublê. Resultado de 26/12/2026 com 50 Cartórios, 20 leituras e 5 envios cada, em uma máquina de poucos núcleos: 1250 pedidos em 4,7 s, todos aceitos, cada leitura só com mensagem do próprio Cartório e cada envio com a chave do próprio Cartório. O que a carga mostrou:
- O orçamento por chave isola: um Cartório com 400 pedidos no minuto teve 300 aceitos e 100 recusados, e os outros 49 foram atendidos.
- O orçamento por endereço é o teto do MailCart inteiro. O padrão era 1200 e passou a 6000 depois desta carga: com 1200, 50 Cartórios atrás de um endereço e 1500 pedidos no minuto deixaram 10 Cartórios sem nenhum pedido aceito. Quem chega primeiro gasta o orçamento. Em produção, ajuste `JMAP_CLIENT_RATE_LIMIT_PER_MINUTE` para o número de Cartórios ativos vezes o limite por chave, ou menos se a sincronização medida couber.
- O endereço do cliente só é o real com `TRUST_PROXY=1` atrás de um proxy que acrescenta o endereço no fim de `X-Forwarded-For`. Sem a variável, no Cloud Run todo cliente aparece com o endereço da borda do Google e divide um orçamento só, no JMAP e no login. Com um balanceador na frente do Cloud Run o último valor passa a ser o do balanceador: conferir antes de ligar.

## O que depende da conta 1
- Terraform: Cloud Run, VM do SMTP, IP fixo, firewall 25/tcp, bucket, conta de serviço.
- Banco: schema, papel `mailflare_app` e GRANT pelo rito, com backup.
- Segredos: `DATABASE_URL`, chave HMAC do GCS, `INBOUND_WEBHOOK_SECRET`, VAPID, sal de sessão e `TURNSTILE_SECRET_KEY`. Valores pela conta 1. Sem `TURNSTILE_SECRET_KEY` o login, o cadastro e a recuperação de senha pela tela são recusados (a verificação falha fechada desde 24/12/2026). A chave do site (`NEXT_PUBLIC_TURNSTILE_SITE_KEY`) entra na construção da imagem.
- Decisão aberta: o Turnstile é serviço da Cloudflare, fora do projeto `ntask-prod-cf236`. Ou se aceita essa dependência só para o widget anti-robô, ou se troca por outro mecanismo. Até decidir, o primeiro acesso depende da chave.
- DNS por domínio de Cartório: MX, SPF, DKIM, DMARC e PTR do IP da VM.
- Gatilho do Cloud Build.

## O que é desta conta (2)
1. mailflare: perfil de produção do container para o GCP, seed e Cloudflare desligados, healthcheck, teste de blobs no GCS.
2. mailflare: teste de isolamento entre dois domínios.
3. mailflare: ler o cabeçalho `X-Mailflare-Resend-Key` no envio JMAP.
4. nTask-mailcart: adaptador JMAP (mesclado, atrás da flag `MAILFLARE_JMAP_ENABLED`, desligada).

## Antes de ligar a flag
Os 10 passos de conferência com o mailflare real (`roteiro-conferencia-real.md`, issue 97), feitos pelo Duet 1: sincronizar, ler, enviar com e sem anexo, chave revogada, dois Cartórios.

## Não medido
Teste de blobs no GCS, custo da instância mínima, entrega do SMTP de entrada pela VM. Nada disso foi executado.

## Rota de saúde

`GET /api/health` responde 200 `{"status":"ok"}` ou 503 `{"status":"fail"}`. Confere o banco e o bucket com leitura, em até 3 segundos, e reusa o resultado por 10 segundos. Responde sem login, porque o monitor do Cloud Run não tem um. Não abre tela nem mostra dado. O motivo da falha sai só no log.

Cada envio grava uma linha no log com `event` igual a `email.send`, `status`, `provider` e `durationMs`. O alerta de falha de envio pode usar essa linha.

## Prazo dos registros de entrega

As duas rotinas nascem desligadas. Sem a variável, ou com valor que não seja um número inteiro de dias, nada muda.

| Variável | O que faz | Prazo da spec |
|---|---|---|
| `OUTBOUND_PAYLOAD_RETENTION_DAYS` | Esvazia a cópia do corpo em `outbound_jobs` de envios terminados. A linha e a mensagem em Enviados ficam. | 30 |
| `WEBHOOK_DELIVERY_RETENTION_DAYS` | Apaga tentativas de webhook terminadas. | 90 |

Ligar é exclusão de dado. Só com ordem escrita do Valdiram e cópia do banco antes.

## Schema próprio e papéis

Medido em 26/12/2026 no PostgreSQL 16 local, com o schema `ntask_mailflare`, um papel dono e um papel `app` só com SELECT, INSERT e UPDATE.

- O schema vai na conexão: `DATABASE_URL=postgres://.../banco?options=-c%20search_path%3Dntask_mailflare`. Nada foi criado em `public`. Os gatilhos também dependem desse `search_path`: SQL manual precisa de `SET search_path` antes.
- O dono aplica as migrações de `drizzle/migrations-pg`. Depois disso o serviço sobe com o papel `app`, sem DDL. Versão nova com migração pendente não sobe com o papel `app`: o dono aplica antes.
- `npm run db:role-check -- <url do dono> <url do app>` confere subida, recebimento, leitura e envio pelo JMAP com os dois papéis. Só em banco descartável.
- Sem DELETE, receber, ler, marcar e enviar funcionam. O rascunho enviado vai para a Lixeira em vez de sumir. As limpezas do que só as telas criavam saíram do agendador do Node. Sobra a limpeza diária do registro de mudanças do JMAP, que falha e grava um erro por dia no log.

## Contagens para os alertas

A cada 5 minutos o modo Node grava uma linha com `event` igual a `delivery.signals`. Só números.

| Campo | Alerta da spec |
|---|---|
| `sendFailed15m` | Falha de envio: maior que 5 |
| `sendFailed60m` dividido por `sendFinished60m` | Falha de envio: maior que 20% |
| `sendOldestWaitSeconds` | Envio parado: maior que 600 |
| `inboundUnprocessed` | Recebimento parado: maior que 0. Nulo quando o banco ou o bucket não respondeu |

A ausência da linha por 15 minutos também é alerta: o agendador parou.

## Conferência da restauração

1. No banco original, na hora do backup: `npm run -s restore:check -- snapshot "$DATABASE_URL" > antes.json`. Conta as linhas de cada tabela e sorteia dez mensagens.
2. Na instância temporária: `npm run -s restore:check -- compare "$URL_RESTAURADA" antes.json`. Sai com código 1 se algo não bate.

Só lê. Mostra contagens e ids, sem conteúdo. Com as variáveis `S3_*` ou `B2_*`, confere também se o MIME e os anexos existem no bucket. Defina `MAILFLARE_DB_DIALECT=postgres`. A contagem só bate se nada for gravado entre o backup e a foto: use a recuperação por ponto no tempo na hora exata da foto.

## Telas fechadas e criação de caixa
Decisão do Valdiram de 26/12/2026 (nTask-coordenacao#185, comentário 8099461084): o mailflare é a estrutura por baixo do MailCart, sem tela e sem login próprios. Quem usa entra pelo MailCart, pelo IdP.

O mailflare responde só a `/api/health`, `/jmap/*`, `/.well-known/jmap` e às entregas assinadas em `/api/inbound` (`server/runtime/served-paths.ts`). O resto recebe 404 antes de chegar às rotas, no servidor Node e no Workers, em produção e em desenvolvimento. Não há variável que abra as telas. O código delas continua no repositório, sem acesso, porque nada se apaga sem o sim do Valdiram.

`TURNSTILE_SECRET_KEY` deixa de ser necessária. As limpezas do que só as telas criavam (sessão, desafio de login, importação, desfazer e assistente) saíram do agendador do Node. O papel do aplicativo não precisa de `DELETE` para o beta. Sem ele, `jmap_changes` cresce uma linha por mudança de mensagem, e a limpeza diária dela registra um erro por dia no log.

A caixa nasce por comando, com o mesmo papel do aplicativo: `node dist/mailbox-create.mjs <endereço> [nome] [--sending=resend|none] [--receiving=resend|none]`. A chave JMAP entra pela variável `MAILBOX_JMAP_KEY` (começa com `ep_` e tem mais 32 caracteres ou mais). O banco guarda só o hash e o comando não imprime a chave. Cada caixa tem conta própria, sem senha, então a chave lê só aquela caixa. Repetir o comando não muda nada. Para trocar a chave de uma caixa, rode com a chave nova e `--revoke-others`: as outras chaves daquela caixa passam a receber 401.

`APP_URL` com o endereço público é obrigatória no servidor: sem ela a sessão JMAP devolve o endereço interno.

Falta sem as telas: ligar o recebimento pelo Resend ou pela AWS (o gancho e o segredo dele eram criados na tela de domínios) e ver os registros de DNS do domínio. O recebimento por SMTP e por `/api/inbound` assinado não depende delas.

## Um bucket por Cartório

Vale para o que chega, os anexos, os rascunhos e os envios de arquivo pelo JMAP.

| Variável | Valor |
|---|---|
| `S3_ENDPOINT` | `storage.googleapis.com` |
| `S3_REGION` | `auto` |
| `S3_BUCKET` | Bucket do sistema. Guarda só o segredo de assinatura gerado, as marcas de entrega repetida e a conferência de saúde |
| `S3_CARTORIO_BUCKETS` | JSON com um bucket por Cartório e os domínios dele: `{"bucket-do-cartorio-a":["cartorio-a.example"],"bucket-do-cartorio-b":["cartorio-b.example"]}` |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | HMAC de uma conta de serviço com acesso a esses buckets |

- O servidor não sobe com `S3_*` e sem `S3_CARTORIO_BUCKETS`. Também não sobe com o JSON errado, com um domínio em dois buckets ou com o bucket do sistema na lista.
- E-mail de domínio sem bucket é recusado com erro temporário e não vai para outro bucket. `mailbox-create` recusa o domínio antes de gravar. Dê ao job o mesmo `S3_CARTORIO_BUCKETS` do servidor.
- O objeto fica em `mailflare/d/<domínio>/...`, o único prefixo que a conta de serviço alcança no bucket do Cartório. Trocar o bucket de um domínio não move o que já foi gravado.
- O backup em JSON do mailflare junta todos os Cartórios num arquivo, por isso é recusado neste modo. O backup é o do Cloud SQL.
- Cartório novo: crie o bucket, acrescente a linha no JSON, publique a revisão e só então rode `mailbox-create`.
- Não medi num bucket real do GCS.

## Publicação no Cloud Run

`cloudbuild.yaml` constrói a imagem e publica o serviço `mailflare-backend`, com uma instância sempre ligada. Ele não cria tabela, caixa nem DNS. O gatilho, na nTask-infra, nasce desarmado.

- `DATABASE_URL` pelo soquete do Cloud SQL precisa de um host no endereço, ou a URL é inválida: `postgres://mailflare_app:<senha>@localhost/ntask-sql-prod?host=/cloudsql/<instância>&options=-c%20search_path%3Dntask_mailflare`.
- A conta de serviço cria e lê em `mailflare/` no bucket do Cartório. Ela não apaga e não substitui objeto. O mesmo e-mail entregue de novo é aceito sem gravar outra vez, e o pedido de apagar deixa o objeto onde está.
- A recuperação do que a fila perdeu num reinício precisa listar `mailflare/`. A condição por prefixo nega a listagem, por isso o bucket do Cartório tem a pasta gerenciada `mailflare/` com leitura para esta conta (nTask-infra).
- Primeira caixa e troca de credencial: `bash scripts/gcp/criar-caixa.sh <endereço> [nome] [--revoke-others]` no Cloud Shell. Ele roda `mailbox-create` num Job com a imagem, o banco e os buckets do serviço. A credencial nasce no segredo `ntask-mailflare-prod-mailbox-jmap-key` e não aparece na tela.
- Recebimento sem máquina própria: o Worker de `deploy/cloudflare-email-relay` entrega em `/api/inbound` assinado, para um domínio ou subdomínio com o DNS na Cloudflare. Trocar o MX de um domínio em uso tira o e-mail do provedor atual. Teste num subdomínio.
- `deploy-update.yml` saiu: ele trocava a `main` inteira pela do projeto original.

## Recebimento pela porta 25

O Cloud Run não abre a porta 25. `node dist/smtp-relay.mjs`, da mesma imagem, roda numa máquina pequena com IP fixo: recebe o e-mail, confere SPF, DKIM e DMARC e entrega assinado em `/api/inbound`.

| Variável | Valor |
|---|---|
| `MAILFLARE_URL` | Endereço https do serviço `mailflare-backend` |
| `SMTP_RELAY_DOMAINS` | Domínios aceitos, separados por vírgula. Os mesmos do `_CARTORIO_BUCKETS` |
| `MAIL_HOSTNAME` | Nome que vai no MX, igual ao PTR do IP fixo |
| `INBOUND_WEBHOOK_SECRET_RESOURCE` | `projects/ntask-prod-cf236/secrets/ntask-mailflare-prod-inbound-webhook-secret/versions/latest`. Lido na partida com a conta da máquina, sem passar por arquivo nem por metadado |
| `SMTP_INBOUND_PORT` | `2525` por padrão. A máquina publica a 25 nela |

- A máquina não tem banco, bucket nem e-mail em disco. Se o serviço não confirma a gravação, quem enviou recebe erro temporário e tenta de novo.
- Domínio fora da lista e endereço que não existe são recusados com 550 na hora. Numa mensagem para vários endereços, um recusado devolve a mensagem inteira, mesmo que os outros tenham recebido.
- O limite é 25 MiB por mensagem.
- A conexão é cifrada com um certificado próprio, criado a cada partida. Servidores de e-mail aceitam, salvo domínio com MTA-STS ou DANE. Para um certificado público, defina `SMTP_TLS_KEY` e `SMTP_TLS_CERT`.
- O resultado de SPF, DKIM e DMARC e o IP de origem viajam dentro da assinatura.
- Para os alertas, cada entrega grava `{"event":"smtp.receive","status":"stored"}`, sem endereço.
- Trocar o segredo: grave a versão nova, publique o serviço e reinicie a máquina. Entre os dois passos a entrega recebe 401, e quem enviou tenta de novo.
