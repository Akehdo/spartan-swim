#!/usr/bin/env bash
# Первичная настройка и обновление VPS (Ubuntu/Debian), запуск от root:
#   DOMAIN=spartan-swim.online EMAIL=you@example.com bash deploy/setup-server.sh
# Повторный запуск безопасен: .env и база не перезаписываются, код и контейнеры обновляются.
set -euo pipefail

DOMAIN="${DOMAIN:?Укажите DOMAIN}"
EMAIL="${EMAIL:-}"
APP_DIR="${APP_DIR:-/opt/spartan-swim}"
SSH_PORT="${SSH_PORT:-$(ss -tlnp | awk '/sshd/ {split($4,a,":"); print a[length(a)]; exit}')}"
cd "$APP_DIR"

echo "==> Пакеты"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq nginx certbot python3-certbot-nginx curl openssl >/dev/null
if ! command -v docker >/dev/null; then curl -fsSL https://get.docker.com | sh; fi
systemctl enable --now docker nginx

echo "==> .env"
if [ ! -f .env ]; then
  owner_pw="$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-16)"
  cat > .env <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 24)
OWNER_LOGIN=owner
OWNER_PASSWORD=${owner_pw}
DOMAIN=${DOMAIN}
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
EOF
  chmod 600 .env
  echo "    Создан .env. Пароль владельца CRM (логин owner): ${owner_pw}"
fi

echo "==> Docker Compose"
mkdir -p backups
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build --wait

echo "==> nginx"
sed "s/__DOMAIN__/${DOMAIN}/g" deploy/nginx/spartan-swim.conf > /etc/nginx/sites-available/spartan-swim.conf
ln -sf /etc/nginx/sites-available/spartan-swim.conf /etc/nginx/sites-enabled/spartan-swim.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx

echo "==> Firewall"
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  [ -n "$SSH_PORT" ] && ufw allow "${SSH_PORT}/tcp"
  ufw allow 80/tcp && ufw allow 443/tcp
fi

echo "==> HTTPS"
if [ ! -d "/etc/letsencrypt/live/${DOMAIN}" ]; then
  email_arg=(--register-unsafely-without-email); [ -n "$EMAIL" ] && email_arg=(-m "$EMAIL")
  certbot --nginx --non-interactive --agree-tos "${email_arg[@]}" --redirect \
    -d "$DOMAIN" -d "www.${DOMAIN}"
else
  echo "    Сертификат уже есть, продление — systemd certbot.timer"
fi

curl -fsS -o /dev/null -w "    https://${DOMAIN}/healthz → %{http_code}\n" "https://${DOMAIN}/healthz" || true
echo "Готово: https://${DOMAIN}/  CRM: https://${DOMAIN}/crm"
