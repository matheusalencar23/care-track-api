# Deploy

A API roda numa VM da Oracle Cloud em São Paulo, com Docker Compose. Esta primeira etapa sobe só a API. O front, os backups e as rotinas agendadas entram depois (ver [Pendências](#pendências)).

```
Internet ──443──▶ Caddy (HTTPS automático) ──▶ api ──▶ postgres
                                                 │
                         Object Storage da Oracle ◀┘  (anexos)
```

- Só o Caddy publica portas (80 e 443). A API e o Postgres ficam na rede interna do Docker.
- O Caddy obtém e renova o certificado HTTPS sozinho (Let's Encrypt) e grava o IP do cliente no `X-Forwarded-For`. A API confia só no IP fixo do Caddy (`TRUST_PROXY=172.31.250.10`), então um `X-Forwarded-For` forjado pelo cliente é ignorado.
- O Caddy não registra as requisições: o log de acesso ficaria com a query string, que pode ter termos de busca e tokens.
- Os segredos ficam só na VM, em `/opt/care-track/.env` (permissão `600`). O GitHub guarda só a chave SSH do deploy.

## Como o deploy acontece

1. Um merge na `master` roda o CI e o semantic-release.
2. Se sair uma versão nova, a imagem é gerada para `amd64` e `arm64` (runners nativos do GitHub) e publicada no GHCR como `<versão>` e `latest`.
3. O job **Deploy** espera a sua aprovação no environment `production` do GitHub.
4. Aprovado, ele copia os arquivos de `deploy/` para `/opt/care-track` (nunca o `.env`) e roda `./deploy.sh <versão>` na VM, que:
   - grava a versão no `.env` e baixa as imagens;
   - aplica as migrações com o dono do schema;
   - sobe a API e espera o healthcheck, conferindo que o `/health` responde a versão nova;
   - se a API não ficar saudável, volta para a versão anterior e termina com erro.
5. Por fim, o workflow confere o `/health` pelo endereço público.

O job Deploy só roda quando a variável `DEPLOY_HOST` existe no repositório. Antes disso, o workflow publica a imagem e para.

A volta automática troca só a imagem: **as migrações não são desfeitas**. Toda migração precisa funcionar com a versão anterior da API ainda no ar (ex.: criar a coluna nova numa versão e só remover a antiga numa versão seguinte).

## Preparação (uma vez)

### 1. VM na Oracle

1. Crie a instância em **São Paulo** (`sa-saopaulo-1`): imagem **Ubuntu 24.04**, forma **VM.Standard.A1.Flex** (ARM, Always Free), por exemplo 2 OCPUs e 12 GB. Se aparecer "Out of capacity", tente de novo mais tarde ou em outro domínio de disponibilidade.
2. Reserve um **IP público** fixo e associe à VM.
3. Na **security list** da VCN, libere a entrada TCP 80, TCP 443 e UDP 443 (a 22 já vem liberada).

### 2. Pacotes e usuário de deploy

Na sua máquina, gere a chave que o GitHub vai usar (sem senha, só para o deploy):

```bash
ssh-keygen -t ed25519 -N "" -C "care-track-deploy" -f care-track-deploy
```

Na VM, como `ubuntu`:

```bash
sudo apt-get update && sudo apt-get upgrade -y
curl -fsSL https://get.docker.com | sudo sh
echo '{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "5" } }' \
  | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker

sudo useradd --create-home --shell /bin/bash --groups docker deploy
sudo install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
echo '<conteúdo de care-track-deploy.pub>' | sudo tee /home/deploy/.ssh/authorized_keys
sudo chown deploy:deploy /home/deploy/.ssh/authorized_keys
sudo chmod 600 /home/deploy/.ssh/authorized_keys
sudo install -d -m 755 -o deploy -g deploy /opt/care-track
```

As imagens Ubuntu da Oracle trazem um firewall (`iptables`) que recusa tudo menos o SSH. Libere o HTTP e o HTTPS antes da regra `REJECT`:

```bash
sudo iptables -L INPUT --line-numbers -n          # anote o número da linha do REJECT
sudo iptables -I INPUT <linha> -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT <linha> -p tcp --dport 443 -j ACCEPT
sudo iptables -I INPUT <linha> -p udp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

O SSH fica aberto para a internet, porque os runners do GitHub não têm IP fixo. As imagens da Oracle já aceitam só chave (sem senha). Confira com `sudo sshd -T | grep -E 'passwordauthentication|permitrootlogin'` e, se quiser, instale o `fail2ban`. As atualizações de segurança automáticas (`unattended-upgrades`) já vêm ligadas no Ubuntu.

### 3. Domínio

Enquanto não houver domínio, use o `sslip.io`, que resolve um nome para o IP contido nele: com o IP `129.151.10.20`, o domínio é `129-151-10-20.sslip.io`, e o Caddy consegue o certificado normalmente. Quando registrar o domínio definitivo, aponte um registro `A` para o IP da VM e troque o `DOMAIN` no `.env`.

### 4. Arquivos e `.env`

Da sua máquina, copie os arquivos e crie o `.env` a partir do modelo:

```bash
scp -i care-track-deploy -r deploy/Caddyfile deploy/compose.yaml deploy/deploy.sh deploy/.env.example deploy/postgres \
  deploy@<ip>:/opt/care-track/
ssh -i care-track-deploy deploy@<ip> \
  'cd /opt/care-track && install -m 600 .env.example .env && chmod 755 deploy.sh postgres/init-roles.sh'
```

Preencha o `/opt/care-track/.env` na VM:

| Variável | Valor |
|---|---|
| `API_VERSION` | Deixe vazio: o `deploy.sh` preenche |
| `DOMAIN` | Ex.: `129-151-10-20.sslip.io` |
| `ACME_EMAIL` | E-mail para avisos do Let's Encrypt |
| `POSTGRES_PASSWORD`, `APP_DB_PASSWORD`, `JWT_SECRET` | `openssl rand -hex 32` para cada um (só letras e números: as senhas vão dentro da URL de conexão) |
| `CORS_ORIGIN` | Vazio até o front existir |
| `EMAIL_VERIFICATION_URL`, `PASSWORD_RESET_HOST` | Páginas do front (provisórias até o front subir) |
| `RESEND_API_KEY`, `RESEND_EMAIL_ORIGIN` | Do Resend, com o domínio de envio verificado |
| `S3_ENDPOINT` | `https://<namespace>.compat.objectstorage.sa-saopaulo-1.oraclecloud.com` |
| `S3_REGION` | `sa-saopaulo-1` |
| `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Bucket e *customer secret key* da Oracle usada pela API (sem `OBJECT_DELETE`) |

O Postgres cria o papel da API (`care_track_app`) com a senha do `APP_DB_PASSWORD` só na primeira vez que o volume é iniciado. Para trocar a senha depois, use `ALTER ROLE` e atualize o `.env`. Os papéis `care_track_auditor` e `care_track_cleaner` são criados sem login pelas migrações e ficam assim até o relatório de acessos e a limpeza de anexos serem configurados.

### 5. Imagem no GHCR

A VM baixa a imagem sem login, então o pacote precisa ser público: no GitHub, em **Packages → care-track-api → Package settings → Change visibility**, escolha **Public**. O código já é público, e a imagem não tem segredos. Se preferir manter privado, rode `docker login ghcr.io` na VM como `deploy`, com um token só de `read:packages`.

### 6. GitHub

Em **Settings** do repositório:

1. **Environments → New environment** `production`:
   - **Required reviewers**: você.
   - **Deployment branches and tags**: só a `master`.
   - **Environment secret** `DEPLOY_SSH_KEY`: o conteúdo de `care-track-deploy` (a chave privada).
2. **Secrets and variables → Actions → Variables** (do repositório, não do environment, porque o workflow consulta a `DEPLOY_HOST` antes de entrar no environment):
   - `DEPLOY_HOST`: o IP da VM.
   - `DEPLOY_USER`: `deploy`.
   - `DEPLOY_DOMAIN`: o mesmo `DOMAIN` do `.env`.
   - `DEPLOY_KNOWN_HOSTS`: a saída de `ssh-keyscan -t ed25519 <ip>`. Confira a impressão digital com a do console da VM (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`) antes de salvar.

Depois disso, apague a chave privada `care-track-deploy` da sua máquina ou guarde-a num cofre de senhas.

### 7. Primeiro deploy

A primeira imagem `arm64` sai na próxima release (as anteriores são só `amd64`). Faça o merge na `master` e aprove o deploy no GitHub. Para rodar à mão uma versão já publicada:

```bash
ssh deploy@<ip> /opt/care-track/deploy.sh 2.2.0
```

## Operação

Na VM, em `/opt/care-track`, como `deploy`:

```bash
docker compose ps                       # situação dos containers
docker compose logs -f api              # logs da API
./deploy.sh 2.1.3                       # voltar ou avançar para uma versão publicada
docker compose exec postgres psql -U care_track care_track
```

## Pendências

- **Backups** do Postgres com restauração testada, antes do primeiro paciente real.
- **Rotinas agendadas:** limpeza de anexos abandonados (com o `care_track_cleaner` e uma credencial com `OBJECT_DELETE`) e limpeza dos tokens expirados.
- **Relatório de acessos** na VM (habilitar o `care_track_auditor`).
- **Front:** imagem própria, atrás do mesmo Caddy, com a API passando para trás do proxy do Next (muda o `TRUST_PROXY`).
- **Monitoramento** e alertas.
- Conferir, com uma requisição real vinda da internet, que o IP gravado na auditoria é o do cliente.
