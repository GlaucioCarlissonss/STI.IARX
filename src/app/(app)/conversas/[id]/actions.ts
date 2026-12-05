'use server'

import { after } from 'next/server'
import { z } from 'zod'
import { uuid } from '@/lib/schemas/campos'
import { createClient } from '@/lib/supabase/server'
import { permitirEscrita } from '@/lib/actions/guarda'
import { mensagemDeErro } from '@/lib/actions/erros'
import type { ActionState } from '@/lib/actions/estado'

/**
 * O balão de chat da conversa: responder dali, sem sair da tela.
 *
 * ## Por que isso NÃO é um segundo caminho de saída
 *
 * A regra escrita em `/conversas` é que toda conversa é um chamado, e a resposta
 * mora no chamado — porque dois lugares de responder produzem duas respostas para
 * "este cliente já foi atendido?".
 *
 * Esta ação **não** manda mensagem: ela grava um **comentário público no
 * chamado**. Quem enfileira a saída é a trigger `trg_comment_para_canal` da
 * migração 0034, exatamente como quando o atendente responde na tela do chamado.
 * O caminho é o mesmo, o registro é o mesmo, e a pergunta "já foi respondido?"
 * continua tendo uma resposta só.
 *
 * A diferença é de onde a pessoa digita. Quem atende pelo WhatsApp passa o dia na
 * lista de conversas; obrigá-lo a abrir o chamado para cada resposta é atrito sem
 * ganho de segurança — o efeito no banco é idêntico.
 *
 * ## A trava do eco continua valendo
 *
 * A trigger ignora comentário com `source = 'integration'` e `external_id`
 * preenchido (o que veio de fora). Esta ação grava `source = 'ui'` com
 * `external_id` nulo, então a mensagem entra na fila — e o que voltar pelo
 * webhook é descartado pelo `fromMe` do adaptador da Evolution.
 */

const respostaSchema = z.object({
  conversation_id: uuid,
  body: z
    .string()
    .trim()
    .min(1, 'Escreva a mensagem antes de enviar.')
    .max(8000, 'Mensagem longa demais para um canal de conversa.'),
})

export async function responderNaConversa(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const gate = await permitirEscrita('canais.conversas.responder', {
    mensagem: 'Sem permissão para responder conversas.',
  })
  if ('error' in gate) return gate
  const { profile } = gate

  const parsed = respostaSchema.safeParse({
    conversation_id: formData.get('conversation_id'),
    body: formData.get('body') ?? '',
  })
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Dados inválidos.' }
  }

  const supabase = await createClient()

  /*
   * A conversa é lida antes de escrever, e no servidor, por dois motivos:
   *
   *   · o `ticket_id` precisa vir do banco, não do formulário — aceitá-lo do
   *     cliente deixaria alguém comentar em chamado de outro cliente;
   *   · conversa fechada não recebe resposta: o comentário criaria uma fila de
   *     saída para uma conversa que já saiu da caixa, e a mensagem sairia sem
   *     contexto para quem responde depois.
   */
  const { data: conversa, error: erroConversa } = await supabase
    .from('channel_conversations')
    .select('id, ticket_id, status')
    .eq('id', parsed.data.conversation_id)
    .maybeSingle<{ id: string; ticket_id: string | null; status: string }>()

  if (erroConversa) return { error: mensagemDeErro(erroConversa) }
  if (!conversa) return { error: 'Conversa não encontrada.' }
  if (conversa.status !== 'aberta') {
    return { error: 'Esta conversa está fechada. Reabra o chamado para voltar a responder.' }
  }
  if (!conversa.ticket_id) {
    /* Conversa sem chamado é canal configurado para não abrir chamado — modo de
       observação. Nesse modo a resposta não sai, e é melhor dizer do que deixar
       a pessoa achar que enviou. */
    return {
      error:
        'Esta conversa não tem chamado vinculado, então não há por onde responder. O canal está em modo de observação.',
    }
  }

  /*
   * ATENÇÃO aos nomes, conferidos em 0005_tickets.sql: a coluna é
   * `visibility` ('public' | 'internal'), NÃO `is_public`; e `source` aceita
   * apenas ('ui', 'api', 'integration', 'email') — 'web' violaria o CHECK.
   *
   * `visibility = 'public'` porque é o que o cliente verá: comentário
   * `internal` não sai para canal nenhum, e gravá-lo aqui faria a resposta
   * nunca chegar, sem erro nenhum aparecer.
   */
  const { error } = await supabase.from('ticket_comments').insert({
    tenant_id: profile.tenant_id,
    ticket_id: conversa.ticket_id,
    author_id: profile.id,
    body: parsed.data.body,
    source: 'ui',
    visibility: 'public',
  })

  if (error) return { error: mensagemDeErro(error) }

  /*
   * DRENA AGORA, e não espera o agendador.
   *
   * O `agendador` do `compose.producao.yml` chama `/api/jobs/run` a cada
   * `JOBS_INTERVALO_SEG` — 300 segundos por padrão. Num chat, cinco minutos de
   * espera é o cliente achando que ninguém o atendeu.
   *
   * ## Por que isto é seguro, e por que era perigoso antes
   *
   * Antes da migração 0066, drenar aqui era uma armadilha:
   * `drenarSaidaDosCanais` lia as linhas `na_fila` e só marcava `enviada` depois
   * de enviar, sem reserva. Um dreno imediato e o do agendador, sobrepostos,
   * liam a MESMA mensagem e o cliente recebia a resposta DUAS vezes — medido, não
   * suposto.
   *
   * Agora a reserva é atômica (`channel_reservar_saida`, `FOR UPDATE SKIP
   * LOCKED`): o segundo dreno pula o que o primeiro reservou.
   *
   * ## Por que `after`, e não `await` nem `void`
   *
   *   · `await` faria o atendente esperar o provedor responder para ver
   *     "enviada", e uma lentidão do WhatsApp viraria lentidão da tela;
   *   · `void` deixaria a promessa solta, e o processo pode encerrar antes de ela
   *     terminar — a mensagem ficaria em `enviando` até a devolução de órfã, dez
   *     minutos depois.
   *
   * `after` roda DEPOIS que a resposta sai, com o runtime ainda vivo.
   *
   * ## Por que a falha não vira erro na tela
   *
   * O comentário já está gravado, e o atendente não tem o que fazer com "o
   * WhatsApp está fora do ar". Se o envio falhar, a mensagem volta para a fila
   * com backoff e o agendador a pega. O erro vai para o log, onde tem quem o
   * resolva.
   */
  after(async () => {
    try {
      const { drenarSaidaDosCanais } = await import('@/lib/canais/saida')
      const { clienteDaSaida } = await import('@/lib/canais/fila-de-saida')
      await drenarSaidaDosCanais(await clienteDaSaida())
    } catch (e) {
      console.error('[conversas] drenagem imediata falhou', e instanceof Error ? e.message : e)
    }
  })

  return { success: 'Mensagem enviada.' }
}
