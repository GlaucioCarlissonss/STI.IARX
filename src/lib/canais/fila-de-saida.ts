import { modoLocal } from '@/lib/db/modo'
import { clienteDaSaidaLocal } from './saida-sql'
import type { ClienteDaSaida, ContextoDaSaida, LinhaReservada } from './saida'

/**
 * Escolhe por qual caminho a fila de saída fala com o banco.
 *
 * ## Por que são dois caminhos, e não um
 *
 * A reserva é uma função SQL atômica (`channel_reservar_saida`, migração 0066).
 * No modo local ela é chamada pelo driver do projeto, que abre conexão direta e
 * aplica `set local role`. No Supabase de verdade ela é chamada por RPC, pelo
 * cliente de serviço. A função SQL é a MESMA — é por isso que a correção de
 * concorrência vale nos dois.
 *
 * Escrever só o caminho do Supabase deixaria o modo local sem fila funcionando,
 * e é o modo local que roda na VPS (`docs/24` §0). Escrever só o local deixaria
 * o projeto quebrado no dia em que ele voltar a usar Supabase.
 *
 * ## `reservado_em`
 *
 * As duas confirmações limpam `reservado_em`. O motivo está em `saida-sql.ts`:
 * um valor antigo ali faria a devolução de reserva órfã reenviar a mensagem.
 */
export async function clienteDaSaida(): Promise<ClienteDaSaida> {
  if (modoLocal()) return clienteDaSaidaLocal()

  /* Import preguiçoso: `admin.ts` lança quando falta a chave de serviço, e a
     mensagem de erro dele é boa — mas não deve derrubar quem roda em modo local,
     onde essa chave não existe de propósito. */
  const { createAdminClient } = await import('@/lib/supabase/admin')
  const supabase = createAdminClient()
  const POR_LOTE = 100

  return {
    async devolverOrfas() {
      const { data, error } = await supabase.rpc('channel_devolver_reservas_orfas')
      if (error) throw new Error(`Devolução de reservas falhou: ${error.message}`)
      return Number(data ?? 0)
    },

    async reservar(limite) {
      const { data, error } = await supabase.rpc('channel_reservar_saida', { p_limite: limite })
      if (error) throw new Error(`Reserva da fila falhou: ${error.message}`)
      return (data ?? []) as LinhaReservada[]
    },

    async contexto(ids) {
      const mapa = new Map<string, ContextoDaSaida>()
      if (ids.length === 0) return mapa

      /*
       * Aqui não há acesso a SQL cru, então a junção é feita em três consultas
       * por lote — e não uma por mensagem, que multiplicaria o custo pelo tamanho
       * da fila.
       */
      for (let i = 0; i < ids.length; i += POR_LOTE) {
        const fatia = ids.slice(i, i + POR_LOTE)

        const { data: msgs, error: e1 } = await supabase
          .from('channel_messages')
          .select('id, channel_id, conversation_id')
          .in('id', fatia)
        if (e1) throw new Error(`Contexto da fila falhou: ${e1.message}`)

        const linhas = (msgs ?? []) as unknown as Array<{
          id: string
          channel_id: string
          conversation_id: string | null
        }>

        const canais = [...new Set(linhas.map((m) => m.channel_id))]
        const conversas = [...new Set(linhas.map((m) => m.conversation_id).filter(Boolean))] as string[]

        const { data: chs, error: e2 } = await supabase
          .from('channels')
          .select('id, kind, status, config, secret_ref')
          .in('id', canais)
        if (e2) throw new Error(`Canais da fila falharam: ${e2.message}`)

        if (conversas.length > 0) {
          const { data: cvs, error: e3 } = await supabase
            .from('channel_conversations')
            .select('id, contato:channel_contacts(external_id)')
            .in('id', conversas)
          if (e3) throw new Error(`Conversas da fila falharam: ${e3.message}`)

          for (const cv of (cvs ?? []) as unknown as Array<{
            id: string
            contato: { external_id: string } | null
          }>) {
            for (const l of linhas) {
              if (l.conversation_id !== cv.id) continue
              const atual = mapa.get(l.id)
              mapa.set(l.id, {
                conversa: cv.contato?.external_id
                  ? { contato: { external_id: cv.contato.external_id } }
                  : null,
                canal: atual?.canal ?? null,
              })
            }
          }
        }

        for (const ch of (chs ?? []) as unknown as Array<{
          id: string
          kind: string
          status: string
          config: Record<string, unknown> | null
          secret_ref: string | null
        }>) {
          for (const l of linhas) {
            if (l.channel_id !== ch.id) continue
            const atual = mapa.get(l.id)
            mapa.set(l.id, {
              conversa: atual?.conversa ?? null,
              canal: {
                kind: ch.kind,
                status: ch.status,
                config: ch.config ?? {},
                secret_ref: ch.secret_ref ?? null,
              },
            })
          }
        }

        /* Linha sem canal e sem conversa precisa existir no mapa, senão
           `contexto.get` devolve undefined e o laço do dreno trata como "canal
           pausado" — o que é mentira: o canal não existe mais. */
        for (const l of linhas) {
          if (!mapa.has(l.id)) mapa.set(l.id, { conversa: null, canal: null })
        }
      }
      return mapa
    },

    async confirmarEnvio(id, externo) {
      const { error } = await supabase
        .from('channel_messages')
        .update({
          status: 'enviada',
          sent_at: new Date().toISOString(),
          ...(externo ? { external_id: externo } : {}),
          last_error: null,
          reservado_em: null,
        })
        .eq('id', id)
      if (error) throw new Error(`Confirmação de envio falhou: ${error.message}`)
    },

    async confirmarFalha(id, dados) {
      const { error } = await supabase
        .from('channel_messages')
        .update({
          status: dados.desistiu ? 'falhou' : 'na_fila',
          attempts: dados.attempts,
          last_error: dados.erro,
          reservado_em: null,
          ...(dados.agendarPara ? { scheduled_for: dados.agendarPara } : {}),
        })
        .eq('id', id)
      if (error) throw new Error(`Confirmação de falha falhou: ${error.message}`)
    },
  }
}
