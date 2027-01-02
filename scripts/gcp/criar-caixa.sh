#!/usr/bin/env bash
# Cria uma caixa do mailflare em produção, ou troca a credencial dela. Roda no Cloud Shell, por quem tem acesso de administrador.
# Usa a imagem, o banco e os buckets do serviço que está no ar. Não envia e-mail, não muda DNS e não mostra a credencial.
# Uso: bash scripts/gcp/criar-caixa.sh <endereço> [nome] [--revoke-others]
#   --revoke-others: as credenciais antigas da caixa param de funcionar.
# Antes: serviço mailflare-backend no ar, segredo ntask-mailflare-prod-mailbox-jmap-key criado, e o domínio no _CARTORIO_BUCKETS do gatilho.
# Desfazer: a caixa não se apaga. Para fechar o acesso, rode de novo com --revoke-others e descarte a credencial nova.
set -euo pipefail
P=ntask-prod-cf236; R=us-central1; SERVICO=mailflare-backend; JOB=mailflare-criar-caixa; SEGREDO=ntask-mailflare-prod-mailbox-jmap-key
[[ "${1:-}" =~ ^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]+$ ]] || { echo "Uso: criar-caixa.sh <endereço em minúsculas> [nome] [--revoke-others]"; exit 1; }
[ "$(gcloud config get-value project 2>/dev/null)" = "$P" ] || { echo "O projeto ativo não é $P. Pare."; exit 1; }
gcloud secrets describe "$SEGREDO" --project="$P" >/dev/null || { echo "Falta o segredo $SEGREDO (nTask-infra). Nada mudou."; exit 1; }

dir="$(mktemp -d)"; trap 'rm -rf "$dir"' EXIT
gcloud run services describe "$SERVICO" --region="$R" --project="$P" --format=json > "$dir/servico.json"
# O Job é o serviço com outro comando: mesma imagem, mesma conta, mesmo banco, mesmos buckets.
python3 - "$dir" "$JOB" "$SEGREDO" "$@" <<'PY'
import json, sys
pasta, job, segredo, *args = sys.argv[1:]
modelo = json.load(open(pasta + "/servico.json"))["spec"]["template"]
c = modelo["spec"]["containers"][0]
env = [e for e in c["env"] if e["name"] in ("DATABASE_URL", "S3_CARTORIO_BUCKETS", "MAILFLARE_DB_DIALECT")]
if not {"DATABASE_URL", "S3_CARTORIO_BUCKETS"} <= {e["name"] for e in env}: sys.exit("O serviço não tem DATABASE_URL e S3_CARTORIO_BUCKETS. Nada mudou.")
mapa = json.loads(next(e["value"] for e in env if e["name"] == "S3_CARTORIO_BUCKETS"))
dominio = args[0].split("@")[1]
if not any(dominio in d for d in mapa.values()): sys.exit("O domínio " + dominio + " não tem bucket no gatilho. Nada mudou.")
env.append({"name": "MAILBOX_JMAP_KEY", "valueFrom": {"secretKeyRef": {"name": segredo, "key": "latest"}}})
notas = {k: v for k, v in modelo["metadata"].get("annotations", {}).items() if k.split("/")[-1] in ("cloudsql-instances", "vpc-access-connector", "vpc-access-egress", "network-interfaces")}
json.dump({
    "apiVersion": "run.googleapis.com/v1", "kind": "Job", "metadata": {"name": job},
    "spec": {"template": {"metadata": {"annotations": notas}, "spec": {"taskCount": 1, "template": {"spec": {
        "maxRetries": 0, "timeoutSeconds": "120", "serviceAccountName": modelo["spec"]["serviceAccountName"],
        "containers": [{"image": c["image"], "command": ["node"], "args": ["dist/mailbox-create.mjs", *args], "env": env, "resources": {"limits": {"cpu": "1", "memory": "512Mi"}}}],
    }}}}},
}, open(pasta + "/job.json", "w"))
PY
python3 -c 'import secrets; print("ep_" + secrets.token_hex(32), end="")' | gcloud secrets versions add "$SEGREDO" --project="$P" --data-file=- >/dev/null
gcloud run jobs replace "$dir/job.json" --region="$R" --project="$P" >/dev/null
gcloud run jobs execute "$JOB" --region="$R" --project="$P" --wait
echo "Caixa pronta. A credencial está só no segredo. Para colar na conexão da caixa, no MailCart:"
echo "  gcloud secrets versions access latest --secret=$SEGREDO --project=$P"
