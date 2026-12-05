import { executarNaSessao } from '@/lib/db/conexao'
import type { ClienteDaSaida, ContextoDaSaida, LinhaReservada } from './saida'

/**
 * A fila de saída sobre o Postgres, pelo driver local do projeto.
 *
 * ## Por que não é o cliente `from()` do Supabase
 *
 * A reserva é uma função SQL (`channel_reservar_saida`) que precisa ser
 * **atômica**: um único `UPDATE ... FOR UPDATE SKIP LOCKED`. Montar isso com
 * `.select()` + `.update()` reintroduziria exatamente a janela entre ler e
 * reservar que a migração 0066 fecha.
 *
 * ## Por que tudo roda como `service_role`
 *
 * A política RLS de `channel_messages` (0034 §9) dá SELECT ao papel
 * `authenticated`, e nada mais — quem insere é a trigger, por função
 * `security definer`. Um UPDATE com a sessão do atendente não altera linha
 * nenhuma, e a fila ficaria presa em `enviando` até a devolução de reserva órfã.
 *
 * Medido, não suposto: com `set role authenticated`, o UPDATE na fila responde
 * **`permission denied for table channel_messages`**. Não é "altera zero linhas
 * em silêncio" — é recusa explícita, que é melhor, mas igualmente impede o envio.
 *
 * A fila é global por desenho: cada linha carrega o próprio `tenant_id`, e o
 * destino vem do canal daquela linha. Não há filtro por tenant aqui de
 * propósito — filtrar pelo tenant de quem chamou faria o dreno de um cliente
 * nunca entregar a mensagem de outro.
 *
 * ## O caso Supabase
 *
 * Quando o projeto roda sobre o Supabase de verdade (`modoLocal()` false), este
 * arquivo não serve: `executarNaSessao` é do driver local. A alternativa é
 * `createAdminClient().rpc('channel_reservar_saida', ...)` — a mesma função SQL,
 * por outro caminho. A escolha fica em `fila-de-saida.ts`.
 */

const SESSAO_DE_SERVICO = { userId: null, claims: {}, papel: 'service_role' as const }

/** Quantos ids por consulta de contexto. */
const LOTE_DE_CONTEXTO = 100

/*
 * POR QUE AS DUAS CONFIRMAÇÕES LIMPAM `reservado_em`
 *
 * A devolução de reserva órfã (0066) procura linha em `enviando` com
 * `reservado_em` velho. Se ele ficasse preenchido depois de um envio bem
 * sucedido, uma linha reaberta mais tarde carregaria uma reserva antiga e seria
 * devolvida à fila por engano — e a mesma mensagem sairia duas vezes, que é
 * exatamente o defeito que a reserva existe para impedir.
 *
 * `updated_at` NÃO serve para essa varredura: o trigger `app.touch_updated_at`
 * (migração 0001) o reescreve em toda escrita, então ele nunca envelhece.
 * Medido: 5 linhas presas há 30 min davam 0 devolvidas quando a varredura
 * olhava `updated_at`.
 */

export function clienteDaSaidaLocal(): ClienteDaSaida {
  return {
    async devolverOrfas() {
      const { rows } = await executarNaSessao(
        SESSAO_DE_SERVICO,
        `select public.channel_devolver_reservas_orfas() as n`,
        [],
      )
      return Number((rows[0] as Record<string, unknown> | undefined)?.['n'] ?? 0)
    },

    async reservar(limite) {
      const { rows } = await executarNaSessao(
        SESSAO_DE_SERVICO,
        `select id, channel_id, conversation_id, body, attempts
           from public.channel_reservar_saida($1)`,
        [limite],
      )
      return rows as unknown as LinhaReservada[]
    },

    async contexto(ids) {
      const mapa = new Map<string, ContextoDaSaida>()
      if (ids.length === 0) return mapa

      /*
       * Uma consulta por lote, e não uma por mensagem. A fila pode ter 50 linhas,
       * e 50 idas ao banco num job de cinco minutos é o tipo de custo que não
       * aparece até a fila crescer.
       *
       * As junções repetem `tenant_id` porque as chaves estrangeiras de conversa
       * e canal são COMPOSTAS `(id, tenant_id)` (0034). Juntar só por `id`
       * funcionaria por acidente enquanto os dados estiverem certos, e falharia
       * em silêncio no dia em que não estivessem.
       */
      for (let i = 0; i < ids.length; i += LOTE_DE_CONTEXTO) {
        const fatia = ids.slice(i, i + LOTE_DE_CONTEXTO)
        const { rows } = await executarNaSessao(
          SESSAO_DE_SERVICO,
          `select m.id,
                  c.external_id as contato_external_id,
                  ch.kind, ch.status, ch.config, ch.secret_ref
             from public.channel_messages m
             left join public.channel_conversations cv
                    on cv.id = m.conversation_id and cv.tenant_id = m.tenant_id
             left join public.channel_contacts c
                    on c.id = cv.contact_id and c.tenant_id = cv.tenant_id
             left join public.channels ch
                    on ch.id = m.channel_id and ch.tenant_id = m.tenant_id
            where m.id = any($1::uuid[])`,
          [fatia],
        )

        for (const r of rows as Record<string, unknown>[]) {
          const external = r['contato_external_id']
          mapa.set(String(r['id']), {
            conversa: external ? { contato: { external_id: String(external) } } : null,
            canal: r['kind']
              ? {
                  kind: String(r['kind']),
                  status: String(r['status']),
                  config: (r['config'] as Record<string, unknown>) ?? {},
                  secret_ref: (r['secret_ref'] as string | null) ?? null,
                }
              : null,
          })
        }
      }
      return mapa
    },

    async confirmarEnvio(id, externo) {
      await executarNaSessao(
        SESSAO_DE_SERVICO,
        `update public.channel_messages
            set status       = 'enviada',
                sent_at      = now(),
                external_id  = coalesce($2, external_id),
                last_error   = null,
                reservado_em = null,
                updated_at   = now()
          where id = $1`,
        [id, externo],
      )
    },

    async confirmarFalha(id, dados) {
      await executarNaSessao(
        SESSAO_DE_SERVICO,
        /*
         * `scheduled_for` só muda quando há data nova. Escrever a data de
         * qualquer jeito deixaria a tabela dizendo "vencida" sobre uma mensagem
         * que já foi dada como perdida — e um relatório de fila passaria a
         * mostrar atraso que não existe.
         *
         * `reservado_em = null`: ver o comentário acima de
         * `clienteDaSaidaLocal`.
         */
        `update public.channel_messages
            set status        = $2,
                attempts      = $3,
                last_error    = $4,
                scheduled_for = coalesce($5::timestamptz, scheduled_for),
                reservado_em  = null,
                updated_at    = now()
          where id = $1`,
        [id, dados.desistiu ? 'falhou' : 'na_fila', dados.attempts, dados.erro, dados.agendarPara],
      )
    },
  }
}
