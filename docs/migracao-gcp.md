# Migração do mailflare do Cloudflare Workers para o GCP (esboço)

Estado em 24/12/2026. Só texto. Nada foi criado em produção. Projeto único: `ntask-prod-cf236`. Decisão do Valdiram de 07/12/2026: o mailflare migra já para o GCP. O detalhe da conta 1 está no issue 97 do nTask-coordenacao (comentários de 24/12 às 01:58).

## O que o código já tem
- Modo Node (`MAILFLARE_RUNTIME=node`): `Dockerfile`, servidor único (web, JMAP, fila, tempo real, agendador) e listener SMTP próprio (`server/index.ts`, `docs/self-hosting.md`). O Worker não precisa ser reescrito.
- Banco PostgreSQL por `DATABASE_URL`. As migrações rodam na partida (`docs/databases.md`).
- Blobs por `S3_*` ou `B2_*` (`src/lib/storage/b2-config.ts`). Para o GCS, o endpoint de interoperabilidade com chave HMAC. Não medi se o `B2Bucket` aceita `storage.googleapis.com`. É o primeiro teste.

## Desenho
1. Cloud Run, um serviço, mínimo de 1 instância (fila e agendador vivem no processo), timeout longo para o WebSocket.
2. Entrada SMTP (porta 25): Cloud Run não aceita. VM pequena no Compute Engine, IP externo fixo, só o listener, entregando ao serviço por `/api/inbound` assinado (`INBOUND_WEBHOOK_SECRET`). O MX aponta para a VM.
3. Envio: Resend no beta, com a chave de cada Cartório enviada em cada envio (`/mnt/project-files/mailflare/desenho-chave-resend-por-caixa.md`). Postal (MIT, servidor próprio) depois do beta, com a porta 25 de saída liberada pelo Google.
4. Banco: schema próprio no `ntask-sql-prod`, papel `mailflare_app` sem DELETE, GRANT pelo rito do Banco.
5. Blobs: um bucket do GCS, prefixo por Cartório.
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
