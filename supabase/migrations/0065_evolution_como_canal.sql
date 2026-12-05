-- =============================================================================
-- 0065 — EVOLUTION ENTRA COMO TIPO DE CANAL PRÓPRIO
--
-- Por que um tipo novo, e não trocar o adaptador do `whatsapp`
-- -----------------------------------------------------------
-- `whatsapp` é a Cloud API oficial da Meta (src/lib/canais/whatsapp.ts), com
-- assinatura HMAC e `phone_number_id` por número. A Evolution fala outro
-- protocolo (Baileys), não assina o webhook e enxerga a instância por nome. São
-- dois integradores diferentes atrás do mesmo nome de produto, e fundi-los
-- significaria que trocar de um para o outro exigiria reescrever o adaptador
-- existente — que hoje é o único caminho oficial e o recomendado no código.
--
-- Com um tipo próprio:
--   · quem tem número oficial não perde nada e não é afetado por esta migração;
--   · migrar de volta é `update channels set kind = 'whatsapp'`, sem código;
--   · a decisão fica VISÍVEL no banco: quem consultar `channels` vê qual canal
--     é oficial e qual é o não-oficial. Isso importa porque o risco de ban é
--     por número e alguém precisa conseguir respondê-lo em auditoria.
--
-- O risco, dito onde ele não se perde
-- -----------------------------------
-- A Evolution usa o protocolo do WhatsApp Web, que viola os termos de uso da
-- Meta: o número pode ser banido, sem aviso e sem recurso. A Cloud API exige
-- conta Business verificada, número dedicado e modelos aprovados, e cobra por
-- conversa. O dono do produto escolheu a Evolution com o conflito à frente —
-- esta migração registra a escolha no comentário da coluna para que a próxima
-- pessoa não a descubra em produção.
--
-- O que NÃO se muda aqui
-- ----------------------
-- O adaptador da Cloud API, o `check` de nenhuma outra coluna e a regra de
-- ingestão (`channel_ingest`) — todos servem aos cinco tipos igualmente. Esta
-- migração só amplia o conjunto de valores de `kind` e confere o formato da
-- configuração do tipo novo.
-- =============================================================================

-- O nome da constraint vem do `check` inline da 0034. O Postgres o imprime
-- como `(kind = ANY (ARRAY[...]))`, e o filtro abaixo ancora nesse formato: se
-- a 0034 estivesse num formato diferente, isto aborta em vez de derrubar a
-- constraint errada — derrubar o `check` de `status` por engano seria pior do
-- que a migração não rodar.
do $$
declare
  v_constraint text;
begin
  select c.conname
    into v_constraint
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
   where n.nspname = 'public'
     and t.relname = 'channels'
     and c.contype = 'c'
     and pg_get_constraintdef(c.oid) like '%(kind = ANY (ARRAY%'
     and pg_get_constraintdef(c.oid) like '%whatsapp%';

  if v_constraint is null then
    raise exception 'constraint de channels.kind não encontrada — a 0034 não está no formato esperado'
      using hint = 'Esperada: (kind = ANY (ARRAY[''whatsapp'', ''email'', ''bitrix24'', ''n8n'']))';
  end if;

  execute format('alter table public.channels drop constraint %I', v_constraint);
end;
$$;

-- SOMENTE AVANÇO: o conjunto de valores só CRESCE, então nenhuma linha
-- existente pode violar a restrição nova e não há período de transição.
alter table public.channels
  add constraint channels_kind_check
  check (kind in ('whatsapp', 'evolution', 'email', 'bitrix24', 'n8n'));

comment on column public.channels.kind is
  'Integrador do canal. `whatsapp` = Cloud API oficial da Meta (assinatura HMAC, phone_number_id). '
  '`evolution` = Evolution API / Baileys, NÃO oficial: o webhook não é assinado (autentica pelo '
  'token da URL) e o número pode ser banido pela Meta sem aviso. Escolha do dono do produto, '
  'registrada aqui para não ser descoberta em produção.';

-- -----------------------------------------------------------------------------
-- O FORMATO DE `config` QUANDO O TIPO É EVOLUTION
--
-- `config` é jsonb livre e continua livre: criar colunas para dois campos que só
-- um tipo usa engessaria os outros quatro. O que falta é conferir o formato,
-- porque `base_url` com caminho ou espaço monta uma URL inválida que só falha na
-- hora de entregar — longe de quem configurou, e sem dizer por quê.
-- -----------------------------------------------------------------------------
create or replace function app.evolution_config_valida()
returns trigger
language plpgsql
as $$
begin
  if new.kind <> 'evolution' then
    return new;
  end if;

  if new.config ? 'base_url'
     and (new.config->>'base_url') !~ '^https://[a-z0-9.-]+(:[0-9]+)?/?$' then
    raise exception 'base_url do canal Evolution precisa ser https://host[:porta], sem caminho'
      using errcode    = '23514',
            constraint = 'channels_evolution_base_url',
            hint = 'Exemplo: https://evolution.suaempresa.com.br';
  end if;

  if new.config ? 'instance'
     and (new.config->>'instance') !~ '^[A-Za-z0-9_-]{1,80}$' then
    raise exception 'nome de instância da Evolution inválido'
      using errcode    = '23514',
            constraint = 'channels_evolution_instance',
            hint = 'Use apenas letras, números, hífen e sublinhado.';
  end if;

  return new;
end;
$$;

drop trigger if exists channels_evolution_config on public.channels;

create trigger channels_evolution_config
  before insert or update of kind, config on public.channels
  for each row execute function app.evolution_config_valida();

comment on function app.evolution_config_valida() is
  'Confere o formato de config.base_url e config.instance quando kind = evolution. '
  'Sem isto, uma URL com caminho ou espaço só falha na hora de entregar, longe de quem configurou.';
