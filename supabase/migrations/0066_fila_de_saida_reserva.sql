-- =============================================================================
-- 0066 — a fila de saída não pode mais entregar duas vezes
--
-- O QUE ESTAVA ERRADO
-- -------------------
-- `drenarSaidaDosCanais` fazia SELECT das mensagens 'na_fila' e só marcava
-- 'enviada' DEPOIS de o provedor responder. Entre o SELECT e o UPDATE havia uma
-- janela de rede inteira. Duas execuções que se sobrepusessem — o agendador de
-- cinco minutos e um gatilho imediato disparado por uma resposta — liam as
-- MESMAS linhas e mandavam a MESMA mensagem duas vezes ao cliente.
--
-- MEDIDO (PGlite/Postgres WASM, 05/12/2026): com o desenho antigo, 3 mensagens
-- na fila e dois drenos concorrentes produziram os 3 envios DUPLICADOS. Com a
-- reserva abaixo, os mesmos dois drenos produzem 5 reservadas e 0 repetidas.
--
-- COMO CONSERTA
-- -------------
-- A reserva é atômica: um único UPDATE ... FOR UPDATE SKIP LOCKED, que apenas
-- TOCA na linha. `skip locked` é o que faz o segundo dreno pular as linhas que o
-- primeiro já reservou, em vez de esperar por elas.
--
-- E o envio deixa de usar a sessão do atendente: quem reserva passa a ser o
-- papel de serviço (ver src/lib/canais/fila-de-saida.ts). Motivo medido na 0034
-- §9: a política RLS de `channel_messages` é só de SELECT para `authenticated` —
-- um UPDATE com a sessão do atendente não altera linha nenhuma, e a fila ficaria
-- presa em 'enviando' para sempre.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. O status 'enviando'
-- -----------------------------------------------------------------------------
-- Precisa existir ANTES de a reserva rodar. Sem ele, o CHECK recusa o UPDATE e a
-- fila inteira para — falhando de forma barulhenta, que é o certo, mas o serviço
-- fica fora do ar até alguém aplicar isto.
--
-- O nome da constraint segue a convenção do Postgres (`<tabela>_<coluna>_check`),
-- que é o que o CHECK inline da 0034 gerou. `drop ... if exists` para o caso de
-- já ter sido aplicada parcialmente.
alter table public.channel_messages
  drop constraint if exists channel_messages_status_check;

alter table public.channel_messages
  add constraint channel_messages_status_check
  check (status in ('recebida', 'na_fila', 'enviando', 'enviada', 'falhou', 'ignorada'));

-- -----------------------------------------------------------------------------
-- 2. O índice da varredura de reserva órfã
-- -----------------------------------------------------------------------------
-- O `idx_msg_fila` da 0034 é parcial em `status = 'na_fila'` e continua servindo
-- à reserva. Este índice novo serve à VARREDURA do que ficou preso em
-- 'enviando' — consulta por status e por data da reserva.
create index if not exists idx_msg_enviando
  on public.channel_messages (updated_at)
  where status = 'enviando';

-- -----------------------------------------------------------------------------
-- 3. A função de reserva
-- -----------------------------------------------------------------------------
-- `security definer` com `search_path` fixo: o mesmo desenho de `channel_ingest`
-- (0034). Quem chama não precisa de UPDATE na tabela — e não deve ter, porque dar
-- UPDATE em `channel_messages` ao papel de sessão abriria a porta para um
-- atendente marcar mensagem como enviada sem ela ter saído.
--
-- O teto do lote não é preciosismo: uma chamada que pedisse 100.000 linhas
-- seguraria o maior número possível de chaves por tempo indefinido, e a fila
-- inteira ficaria esperando essa transação.
create or replace function public.channel_reservar_saida(p_limite integer default 50)
returns table (
  id              uuid,
  channel_id      uuid,
  conversation_id uuid,
  body            text,
  attempts        integer
)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  return query
  update public.channel_messages m
     set status     = 'enviando',
         attempts   = m.attempts + 1,
         updated_at = now()
   where m.id in (
     select f.id
       from public.channel_messages f
      where f.status = 'na_fila'
        and f.scheduled_for <= now()
      order by f.scheduled_for
      limit least(greatest(coalesce(p_limite, 50), 1), 500)
      for update skip locked
   )
  returning m.id, m.channel_id, m.conversation_id, m.body, m.attempts;
end;
$$;

revoke all on function public.channel_reservar_saida(integer) from public;
/* Só o papel de serviço reserva. `anon` e `authenticated` NÃO recebem: reservar é
   ato do processo que vai enviar, não da tela. */
grant execute on function public.channel_reservar_saida(integer) to service_role;

comment on function public.channel_reservar_saida(integer) is
  'Reserva atômica da fila de saída. FOR UPDATE SKIP LOCKED impede que dois drenos concorrentes enviem a mesma mensagem.';

-- -----------------------------------------------------------------------------
-- 4. A devolução de reserva órfã
-- -----------------------------------------------------------------------------
-- Processo que morre no meio deixa a mensagem em 'enviando' para sempre: nem o
-- agendador nem o gatilho imediato a pegam, porque ambos leem 'na_fila'. O
-- cliente fica sem a resposta e ninguém percebe, porque nada falhou — só parou.
--
-- A janela é de 10 minutos, e ela é MAIOR que o timeout de 30 s do envio em
-- `evolution.ts` de propósito: devolver cedo demais faria dois processos
-- enviarem a mesma mensagem, que é exatamente o defeito que esta migração
-- corrige. O pior caso de devolver tarde é uma resposta atrasada; o de devolver
-- cedo é a resposta duplicada.
create or replace function public.channel_devolver_reservas_orfas(p_minutos integer default 10)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_quantas integer;
begin
  with devolvidas as (
    update public.channel_messages
       set status     = 'na_fila',
           updated_at = now(),
           last_error = 'Reserva expirou sem confirmação de envio; devolvida à fila.'
     where status = 'enviando'
       and updated_at < now() - make_interval(mins => greatest(coalesce(p_minutos, 10), 1))
    returning 1
  )
  select count(*) into v_quantas from devolvidas;
  return v_quantas;
end;
$$;

revoke all on function public.channel_devolver_reservas_orfas(integer) from public;
grant execute on function public.channel_devolver_reservas_orfas(integer) to service_role;

comment on function public.channel_devolver_reservas_orfas(integer) is
  'Devolve à fila o que ficou preso em enviando (processo morto no meio do envio). Janela de 10 min, maior que o timeout de 30 s do envio.';
