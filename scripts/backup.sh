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
# O SEGUNDO ARTEFATO: O VOLUME DO WHATSAPP
# ----------------------------------------
# Com o canal `evolution` ligado, o banco deixa de ser o único lugar com estado
# que dói perder. As credenciais de sessão do Baileys moram num volume Docker, e
# é delas que depende o pareamento sem QR novo. Um `down -v` apagaria as duas
# coisas de uma vez — por isso este script copia as duas.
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
# O VOLUME DO WHATSAPP
# -----------------------------------------------------------------------------
# Sem isto, o backup do banco não basta: as credenciais de sessão do Baileys
# moram em volume, e é delas que depende o pareamento sem QR novo. Um
# `docker compose down -v` — ou um disco que morre — apagaria os dois lados, e
# cada cliente teria de escanear QR outra vez.
#
# Vai em `tar` e não em `pg_dump` porque não é banco: é diretório.
#
# A FALHA AQUI NÃO DERRUBA O BACKUP DO BANCO. O dump acima já está pronto e
# conferido quando este bloco roda — abortar tudo por causa do volume faria o
# backup inteiro parecer quebrado, e o banco é a parte que dói mais perder.
#
# O nome do contêiner vem de EVOLUTION_CONTAINER porque o compose gera nomes com
# o prefixo do diretório (`sti-evolution-1`, `app-evolution-1`, ...). O padrão
# abaixo cobre o caso comum; quem renomeou passa a variável.
if command -v docker > /dev/null 2>&1; then
  NOME_EVOLUTION="${EVOLUTION_CONTAINER:-}"
  if [ -z "$NOME_EVOLUTION" ]; then
    # Descobre pelo rótulo do compose, em vez de adivinhar o nome.
    NOME_EVOLUTION="$(docker ps --filter 'label=com.docker.compose.service=evolution' \
      --format '{{.Names}}' | head -n 1)"
  fi

  if [ -n "$NOME_EVOLUTION" ]; then
    ARQ_EVOLUTION="$DESTINO/evolution-instances-${CARIMBO}.tar.gz"
    echo "==> Copiando o volume de sessões do WhatsApp ($NOME_EVOLUTION)"
    ALVO_ABS="$(cd "$DESTINO" && pwd)"

    # `--volumes-from` monta os MESMOS volumes do contêiner: é o caminho que não
    # depende de saber o nome do volume, e o que sobrevive a `docker compose`
    # recriar o serviço com outro nome de volume.
    if docker run --rm \
      --volumes-from "$NOME_EVOLUTION" \
      -v "$ALVO_ABS:/saida" \
      alpine:3 tar czf "/saida/$(basename "$ARQ_EVOLUTION")" -C /evolution instances 2>/dev/null; then
      # A conferência mínima, igual à do dump: um tar que não lista está
      # corrompido, e descobrir isso agora custa um segundo.
      if tar tzf "$ARQ_EVOLUTION" > /dev/null 2>&1; then
        echo "==> Pronto: $ARQ_EVOLUTION ($(du -h "$ARQ_EVOLUTION" | cut -f1))"
        echo "$ARQ_EVOLUTION"
      else
        echo "AVISO: o tar do volume do WhatsApp não lista. Não confie nele." >&2
      fi
    else
      echo "AVISO: não consegui copiar o volume do WhatsApp. O backup do banco está íntegro." >&2
    fi
  else
    echo "==> Sem contêiner de WhatsApp nesta máquina; nada a copiar."
  fi
fi
