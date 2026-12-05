#!/usr/bin/env bash
# =============================================================================
# Backup do banco — e a prova de que ele volta.
#
# POR QUE ESTE ARQUIVO EXISTE SEPARADO DO `restaurar.sh`
# ------------------------------------------------------
# Porque são dois atos com públicos diferentes: este roda sozinho, de madrugada,
# sem ninguém olhando; o outro roda com alguém angustiado do lado. Misturá-los
# num script com um `--modo` faria o caminho perigoso compartilhar código com o
# caminho rotineiro, e a flag errada apagaria um banco.
#
# O FORMATO
# ---------
# `--format=custom` (-Fc), e não SQL em texto. Três motivos, nesta ordem:
#
#  1. `pg_restore` consegue restaurar TABELA A TABELA a partir dele. Num SQL de
#     texto, recuperar uma tabela só é editar um arquivo de 400 MB à mão — e é
#     exatamente isso que alguém precisa fazer no pior dia.
#  2. Ele já vem comprimido.
#  3. `pg_restore --list` mostra o conteúdo sem restaurar nada, o que permite
#     conferir um arquivo antes de confiar nele.
#
# O QUE ELE NÃO FAZ
# -----------------
# Não envia para lugar nenhum. Backup que mora no mesmo disco do banco não é
# backup — é cópia. Mandar para fora é decisão de infraestrutura (bucket, outro
# host, fita), e o runbook em `docs/24` diz como; este script produz o arquivo e
# imprime o caminho, que é o que qualquer um desses caminhos consome.
#
# O SEGUNDO ARTEFATO: O WHATSAPP
# -----------------------------
# Com o canal `evolution` ligado, o banco deixa de ser o único lugar com estado
# que dói perder. O pareamento do WhatsApp mora FORA do banco do produto, e é
# dele que depende reconectar sem pedir QR novo a cada cliente.
#
# Uso:  bash scripts/backup.sh [destino]
# Env:  PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE  (padrões abaixo)
# =============================================================================
set -euo pipefail

PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5433}"
PGUSER="${PGUSER:-postgres}"
PGDATABASE="${PGDATABASE:-sti_iarx_dev}"
export PGHOST PGPORT PGUSER PGDATABASE

DESTINO="${1:-${BACKUP_DIR:-./backups}}"
mkdir -p "$DESTINO"

CARIMBO="$(date -u +%Y%m%dT%H%M%SZ)"
ARQUIVO="$DESTINO/${PGDATABASE}-${CARIMBO}.dump"

echo "==> Copiando ${PGDATABASE} de ${PGHOST}:${PGPORT}"

# `--no-owner` e `--no-privileges`: o dono e os GRANTs são recriados pelas
# migrações, e carregá-los no dump faria a restauração exigir que os mesmos
# papéis existissem com os mesmos nomes na máquina de destino. Num dia ruim,
# isso é a diferença entre restaurar e não restaurar.
pg_dump \
  --format=custom \
  --compress=6 \
  --no-owner \
  --no-privileges \
  --file="$ARQUIVO" \
  "$PGDATABASE"

TAMANHO="$(du -h "$ARQUIVO" | cut -f1)"

# A conferência mínima: um arquivo que o `pg_restore` não consegue nem LISTAR
# está corrompido, e descobrir isso agora custa um segundo. Descobrir depois
# custa o banco.
if ! pg_restore --list "$ARQUIVO" > /dev/null 2>&1; then
  echo "ERRO: o arquivo gerado não é um dump legível. Não confie nele." >&2
  exit 1
fi

OBJETOS="$(pg_restore --list "$ARQUIVO" | grep -c '^[0-9]' || true)"

echo "==> Pronto: $ARQUIVO  ($TAMANHO, $OBJETOS objetos)"
echo "$ARQUIVO"

# -----------------------------------------------------------------------------
# O WHATSAPP: O REDIS (a sessão) E OS VOLUMES
# -----------------------------------------------------------------------------
# ## Onde a sessão do Baileys realmente fica
#
# Na Evolution 2.3.8, `defineAuthState()` escolhe nesta ordem:
#   1. PROVIDER_SESSION habilitado                     → provider externo
#   2. CACHE.REDIS.ENABLED && CACHE.REDIS.SAVE_INSTANCES → **Redis**
#   3. DATABASE.SAVE_DATA.INSTANCE                     → tabela `Session` do Postgres
#
# O `compose.producao.yml` define `CACHE_REDIS_SAVE_INSTANCES=true`, então as
# credenciais vão para um hash no **Redis** (`useMultiFileAuthStateRedisDb` →
# `cache.hSet(instanceId, ...)`, com o prefixo de `CACHE_REDIS_PREFIX_KEY`).
# O diretório `/evolution/instances` fica VAZIO, e o `Session` do Postgres também.
#
# Por isso o artefato que importa aqui é o **volume do Redis**. Copiar só o
# `/evolution/instances` — como a primeira versão deste bloco fazia — produzia um
# tar de um diretório vazio: o backup "passava", imprimia "Pronto" e não salvava
# nada do pareamento. Medido: o `/evolution/instances` de uma instalação com
# Redis ligado lista uma pasta vazia.
#
# ## A falha aqui não derruba o backup do banco
#
# O dump do Postgres já está pronto e conferido quando este bloco roda. Abortar
# tudo por causa do Redis faria o backup inteiro parecer quebrado, e o banco é a
# parte que dói mais perder.
#
# ## O nome do contêiner vem do rótulo do compose
#
# `docker ps --filter label=com.docker.compose.service=...` em vez de adivinhar o
# prefixo do diretório (`sti-evolution-1`, `app-evolution-1`, ...). Sobrescreve
# com `EVOLUTION_CONTAINER=` e `EVOLUTION_REDIS_CONTAINER=` quando o serviço não
# foi criado pelo compose.
if command -v docker > /dev/null 2>&1; then
  ALVO_ABS="$(cd "$DESTINO" && pwd)"

  nome_do_servico() {
    docker ps --filter "label=com.docker.compose.service=$1" \
      --format '{{.Names}}' 2>/dev/null | head -n 1
  }

  # $1 = contêiner; $2 = caminho DENTRO dele; $3 = arquivo de saída.
  # `--volumes-from` monta os MESMOS volumes do contêiner: não depende de saber o
  # nome do volume, e sobrevive a um `compose up` que o recrie.
  copiar_volume() {
    local container="$1" caminho="$2" saida="$3"

    if docker run --rm \
      --volumes-from "$container" \
      -v "$ALVO_ABS:/saida" \
      alpine:3 tar czf "/saida/$(basename "$saida")" -C "$caminho" . 2>/dev/null; then
      # A conferência mínima: um tar que não lista está corrompido, e descobrir
      # isso agora custa um segundo. Descobrir depois custa o pareamento.
      if tar tzf "$saida" > /dev/null 2>&1; then
        echo "==> Pronto: $saida ($(du -h "$saida" | cut -f1))"
        return 0
      fi
      echo "AVISO: o tar de $caminho não lista. Não confie nele." >&2
      return 1
    fi
    echo "AVISO: não consegui copiar $caminho de $container." >&2
    return 1
  }

  # ---- O REDIS: é aqui que a sessão mora ----
  REDIS_EVO="${EVOLUTION_REDIS_CONTAINER:-$(nome_do_servico evolution-redis)}"
  if [ -n "$REDIS_EVO" ]; then
    ARQ_REDIS="$DESTINO/evolution-redis-${CARIMBO}.tar.gz"
    echo "==> Copiando o Redis do WhatsApp — a sessão do Baileys ($REDIS_EVO)"
    # Se isto falhar, o pareamento NÃO está salvo, e o aviso diz isso em vez de
    # deixar alguém descobrir no dia que precisar restaurar.
    copiar_volume "$REDIS_EVO" /data "$ARQ_REDIS" \
      || echo "AVISO: o backup do PARECIMENTO do WhatsApp FALHOU." >&2
  else
    echo "==> Sem Redis do WhatsApp nesta máquina."
  fi

  # ---- Os volumes de mídia e store: não têm a sessão, mas têm valor ----
  EVO="${EVOLUTION_CONTAINER:-$(nome_do_servico evolution)}"
  if [ -n "$EVO" ]; then
    ARQ_EVO="$DESTINO/evolution-volumes-${CARIMBO}.tar.gz"
    echo "==> Copiando mídia e store do WhatsApp ($EVO)"
    # Não é a sessão: isso está no Redis, acima. Falhar aqui não impede o piloto.
    copiar_volume "$EVO" /evolution "$ARQ_EVO" || true
  fi
fi

# -----------------------------------------------------------------------------
# O QUE ESTE SCRIPT NÃO GUARDA, E TEM DE SER DITO
# -----------------------------------------------------------------------------
# O pareamento é restaurável a partir do Redis acima. Mas depois de um BAN não há
# o que restaurar: na 2.3.8 os códigos que não reconectam (`401 loggedOut`,
# `403 forbidden`, `402`, `406`) disparam `logout.instance`, e o `cleaningUp()`
# APAGA o hash do Redis e o diretório da instância. Restaurar o backup depois
# disso traria uma credencial que o WhatsApp já recusou.
#
# Ou seja: este backup protege contra disco que morre e contra `down -v`. Não
# protege contra ban — nada protege, é o risco do canal não oficial.
