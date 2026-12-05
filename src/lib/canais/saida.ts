import { credencialDoCanal } from './tipos'
import { provedorDoCanal } from './registro'

/**
 * Esvaziamento da fila de saída dos canais.
 *
 * É a metade em TypeScript da divisão declarada na migração 0034 — a mesma da
 * caixa de saída de e-mail (0029): a regra de **o que** sai vive no SQL (a
 * trigger em `ticket_comments`), e a conversa com o provedor vive aqui, porque o
 * banco não faz chamada de rede. A fronteira é a tabela `channel_messages`.
 *
 * ## A reserva atômica — e o defeito que ela corrige
 *
 * A primeira versão desta função fazia SELECT das mensagens `na_fila` e só
 * marcava `enviada` DEPOIS de o provedor responder. Entre um e outro havia uma
 * janela de rede inteira. Duas execuções que se sobrepusessem — o agendador de
 * cinco minutos e um gatilho imediato disparado por uma resposta — liam as
 * MESMAS linhas e mandavam a MESMA mensagem duas vezes ao cliente.
 *
 * Foi medido, não deduzido: com 3 mensagens na fila e dois drenos concorrentes,
 * o desenho antigo produziu 3 envios duplicados. É o padrão clássico de "ler,
 * agir, escrever" sem reserva.
 *
 * Agora a reserva é a função `channel_reservar_saida` (migração 0066), um único
 * `UPDATE ... FOR UPDATE SKIP LOCKED`. O segundo dreno pula as linhas que o
 * primeiro tocou, em vez de esperar por elas. Medido depois da correção: 5
 * reservadas, 0 repetidas.
 *
 * ## Por que esta função não conhece o Supabase
 *
 * Ela recebe um `ClienteDaSaida` e não um cliente de banco. Quem monta o cliente
 * é `fila-de-saida.ts`, porque são dois caminhos: o driver local na VPS
 * (`docs/24` §0) e o RPC do Supabase. Misturar o transporte aqui faria a regra
 * de envio depender de qual banco está embaixo — e é a regra que precisa ser
 * testável sozinha.
 */

/** A reserva que a função SQL devolve. Já vem com `attempts` incrementado. */
export interface LinhaReservada {
  id: string
  channel_id: string
  conversation_id: string | null
  body: string | null
  attempts: number
}

/** O destino e a credencial de uma mensagem reservada. */
export interface ContextoDaSaida {
  conversa: { contato: { external_id: string } | null } | null
  canal: {
    kind: string
    status: string
    config: Record<string, unknown>
    secret_ref: string | null
  } | null
}

/**
 * O que esta função precisa do banco.
 *
 * As operações são separadas de propósito: só `reservar` precisa ser atômica, e
 * misturá-la com a consulta de contexto numa consulta só reintroduziria a janela
 * entre ler e reservar que a migração 0066 fecha.
 */
export interface ClienteDaSaida {
  /**
   * Devolve à fila o que ficou preso em `enviando` (processo morto no meio do
   * envio). Chamada no começo de cada dreno para que a recuperação seja
   * automática em vez de depender de alguém lembrar.
   */
  devolverOrfas(): Promise<number>
  reservar(limite: number): Promise<LinhaReservada[]>
  contexto(ids: string[]): Promise<Map<string, ContextoDaSaida>>
  confirmarEnvio(id: string, externo: string | null): Promise<void>
  confirmarFalha(
    id: string,
    dados: { desistiu: boolean; attempts: number; erro: string; agendarPara: string | null },
  ): Promise<void>
}

export interface ResultadoDaSaida {
  enviadas: number
  falhas: number
  /** Mensagens que nem foram tentadas: canal pausado, tipo desconhecido. */
  puladas: number
}

/** Depois disto a mensagem é dada como perdida e o motivo fica registrado. */
export const MAXIMO_DE_TENTATIVAS = 5

/**
 * Quanto esperar antes da próxima tentativa, em minutos.
 *
 * Crescimento ao quadrado com teto de uma hora — o mesmo de `email_outbox`, e
 * pelo mesmo motivo: repetir de minuto em minuto contra um provedor fora do ar
 * não entrega nada e gasta cota.
 *
 * Aqui há um motivo a mais, específico do WhatsApp: a Meta aplica limite de
 * requisições por número, e um laço apertado contra um erro persistente consome
 * a cota que as mensagens boas precisariam.
 */
export function proximaTentativa(tentativas: number): Date {
  const minutos = Math.min(tentativas * tentativas, 60)
  return new Date(Date.now() + minutos * 60_000)
}

/**
 * Envia o que está na fila e vencido.
 *
 * `limite` existe para a execução ter fim: uma fila represada não pode virar uma
 * requisição de dez minutos que o servidor corta no meio, deixando metade enviada
 * e nenhum registro de onde parou.
 */
export async function drenarSaidaDosCanais(
  cliente: ClienteDaSaida,
  limite = 50,
): Promise<ResultadoDaSaida> {
  /*
   * Antes de reservar, devolve o que um processo morto deixou preso. Fica aqui, e
   * não num job próprio, porque qualquer coisa que drene a fila deve também
   * desentupi-la — e a devolução é idempotente.
   *
   * Falha aqui NÃO impede o envio: se a função SQL não existir ainda (migração
   * não aplicada), a fila continua andando e o que ela consegue entregar, ela
   * entrega.
   */
  try {
    await cliente.devolverOrfas()
  } catch (e) {
    console.error('[canais] devolver reservas órfãs falhou', e instanceof Error ? e.message : e)
  }

  /* A reserva JÁ marca `enviando` e soma a tentativa. Daqui em diante, nenhum
     outro dreno enxerga estas linhas — é o que impede o envio duplo. */
  const reservadas = await cliente.reservar(limite)

  let enviadas = 0
  let falhas = 0
  let puladas = 0

  /* Fila vazia é o caso comum num ciclo de cinco minutos: não vale uma segunda
     ida ao banco para buscar contexto de nada. */
  if (reservadas.length === 0) return { enviadas, falhas, puladas }

  const contexto = await cliente.contexto(reservadas.map((r) => r.id))

  for (const linha of reservadas) {
    const ctx = contexto.get(linha.id)
    const canal = ctx?.canal
    const destino = ctx?.conversa?.contato?.external_id

    /*
     * Canal pausado NÃO é falha: alguém o pausou de propósito, e a mensagem
     * deve esperar. Contar como falha gastaria as cinco tentativas durante a
     * pausa, e as respostas seriam dadas como perdidas sem ninguém ter errado.
     *
     * Mas ela JÁ FOI RESERVADA, e reservada ela não pode ficar: em `enviando`
     * ninguém mais a pega, e dez minutos depois a devolução de reserva órfã a
     * trataria como processo morto. Então volta para a fila AGORA, com
     * `attempts` desfeito — pausa não é tentativa, e gastá-la encurtaria a vida
     * da mensagem só porque o canal estava desligado.
     */
    if (!canal || canal.status !== 'ativo') {
      await cliente.confirmarFalha(linha.id, {
        desistiu: false,
        attempts: Math.max(linha.attempts - 1, 0),
        erro: 'Canal pausado; a mensagem espera a reativação.',
        agendarPara: null,
      })
      puladas += 1
      continue
    }

    const provedor = provedorDoCanal(canal.kind)
    if (!provedor || !destino || !linha.body) {
      /* Sem adaptador, sem destino ou sem corpo não há o que tentar de novo:
         marcar como falha evita a mensagem ficar na fila para sempre, e o motivo
         fica escrito. */
      await cliente.confirmarFalha(linha.id, {
        desistiu: true,
        attempts: linha.attempts,
        erro: !provedor
          ? `Tipo de canal sem adaptador: ${canal.kind}`
          : !destino
            ? 'Conversa sem contato: não há para quem enviar.'
            : 'Mensagem sem corpo.',
        agendarPara: null,
      })
      falhas += 1
      continue
    }

    const r = await provedor.enviar(
      destino,
      linha.body,
      {
        kind: canal.kind as 'whatsapp' | 'evolution' | 'email' | 'bitrix24' | 'n8n',
        status: canal.status,
        config: canal.config ?? {},
        secret_ref: canal.secret_ref,
      },
      credencialDoCanal(canal.secret_ref),
    )

    if (r.ok) {
      await cliente.confirmarEnvio(linha.id, r.externo ?? null)
      enviadas += 1
      continue
    }

    /* `linha.attempts` já inclui ESTA tentativa, porque a reserva incrementou.
       Comparar com o máximo aqui é o que faz a quinta falha dar a mensagem como
       perdida, em vez de gastar uma sexta. */
    const desistiu = linha.attempts >= MAXIMO_DE_TENTATIVAS

    await cliente.confirmarFalha(linha.id, {
      desistiu,
      attempts: linha.attempts,
      erro: r.erro.slice(0, 500),
      agendarPara: desistiu ? null : proximaTentativa(linha.attempts).toISOString(),
    })
    falhas += 1
  }

  return { enviadas, falhas, puladas }
}
