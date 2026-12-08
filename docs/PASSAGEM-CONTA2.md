# Passagem da conta 2: mailflare no GCP

Escrita em 08/12/2026. Plano completo: project files, mailflare/plano-migracao-gcp.md. Sem dado pessoal nem segredo neste arquivo.

## Estado
- mailflare #1 (S3_ENDPOINT para GCS) e #2 (teste de isolamento entre Cartórios) estão mescladas. Não há PR aberta no mailflare.
- nTask-mailcart #718 (spec 151, adaptador JMAP) está mesclada. O código do adaptador não começou.
- Nada foi implantado no GCP. Nenhuma chamada real ao GCS, ao Resend ou ao mailflare foi medida.

## Decisões do Valdiram que valem
- O mailflare entra no beta de 18/12 e substitui o Lark. Roda no projeto ntask-prod-cf236 e em nenhum outro.
- Caixas do Lark: começar do zero, o histórico fica no Lark. Nenhuma caixa existe sem que um Cartório a crie.
- Envio: Resend agora, Postal (licença MIT) depois do beta. O mailflare tem licença AGPL-3.0.
- Cada Cartório cria a própria conta no Resend e cola a chave na tela do cartão "E-mail de envio", em Configurações do Shell, aba Geral (v44/telas/Configurações.dc.html). Níveis 4 e 5. A chave é só escrita, nunca volta. Não há conta única da CF236 nem segredo único para isso.

## Arquitetura proposta
Cloud Run para web e JMAP, VM com IP fixo para o SMTP de entrada (Cloud Run não aceita porta 25), schema no ntask-sql-prod, bucket no GCS (S3_ENDPOINT=storage.googleapis.com, S3_REGION=auto). O nome do bucket não pode ter ponto.

## Pendências da conta 1 (pedidas no issue 4)
- Terraform, banco (schema e papel mailflare_app), segredo de aplicação para cifrar chaves, bucket e credencial HMAC, DNS (MX, SPF, DKIM, DMARC) por domínio de Cartório, deploy.
- Decidir quem faz a tela do cartão no Shell e qual módulo guarda a chave por Cartório. Recomendação postada: nTask-checkout, por já enviar o recibo e ser da conta 2.

## Próximos passos
1. Código do adaptador JMAP no nTask-mailcart, atrás de chave desligada (spec 151).
2. No mailflare, trocar a chave única do Resend (app_settings.resend_api_key, em texto simples) pela chave por Cartório, depois que a conta 1 decidir onde ela mora.
3. Teste de isolamento para anexo, JMAP e backup (a PR #2 não cobre).

## Armadilhas
- A chave única do Resend hoje fica em texto simples no banco. Não usar em produção.
- Resend gratuito: 3.000 por mês, 100 por dia, 3 domínios, domínio próprio verificado obrigatório (resend.com/pricing).
- O GCP bloqueia saída na porta 25. O Resend por API usa HTTPS e não é afetado.
- O mailflare não tem IMAP. O MailCart hoje fala IMAP e SMTP, então o adaptador troca sincronização e envio.
- Uma migration no mailflare precisa dos três dialetos (SQLite, PostgreSQL, MySQL). Veja CLAUDE.md.
- O CI do fork não roda. Rodar `npm ci && node --test tests/*.test.mjs` à mão.
