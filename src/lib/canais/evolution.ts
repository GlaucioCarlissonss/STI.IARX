import { primeiroTexto, dataIso } from './n8n'
import { erroDeEntrega, type MensagemNormalizada, type Provedor } from './tipos'

/**
 * WhatsApp pela **Evolution API** (protocolo Baileys, não-oficial).
 *
 * ## Por que este arquivo existe, contra o conselho do vizinho
 *
 * `whatsapp.ts` implementa a Cloud API oficial da Meta e diz, no próprio
 * cabeçalho, que bibliotecas do WhatsApp Web violam os termos de uso e têm o
 * número banido sem aviso. Isso continua verdade.
 *
 * Mesmo assim o dono do produto decidiu usar a Evolution — duas vezes, com o
 * conflito na frente. É decisão dele e o risco é do negócio dele; o meu trabalho
 * é entregar o risco **visível e contido**, não esconder nem recusar.
 *
 * O que "contido" significa aqui, concretamente:
 *
 *   · **Adaptador separado, nunca substituto.** A Cloud API continua em
 *     `whatsapp.ts` e o tipo `whatsapp` continua sendo ela. Este arquivo atende
 *     o tipo `evolution`, criado pela migração 0065. Quem tem número oficial não
 *     perde nada, e migrar de volta é trocar o `kind` do canal — não reescrever
 *     código.
 *   · **A tela diz o risco.** O rótulo é "Evolution (não oficial)" e a lista de
 *     exigências avisa do ban antes de alguém cadastrar número.
 *   · **Segredo só no ambiente.** A api key nunca vai para coluna de tabela:
 *     fica no ambiente, e o banco guarda só o NOME da variável (`secret_ref`),
 *     o mesmo contrato do canal oficial (ADR-009).
 *
 * ## O que este adaptador NÃO faz, e por quê
 *
 * Não cria instância, não gera QR Code e não pareia aparelho. Isso é operação de
 * quem conecta o número (uma pessoa lê o QR com o celular), e não tem lugar no
 * caminho de um webhook: a rota de entrada existe para receber mensagem. Ficam
 * separados para que uma falha na conexão não possa derrubar o recebimento.
 *
 * ## A assinatura não existe — e isso é o ponto mais fraco do canal
 *
 * A Evolution não assina o webhook; não há HMAC equivalente ao
 * `X-Hub-Signature-256` da Meta. O que autentica é o **segredo na URL**
 * (`/api/canais/<token>`), conferido pela rota antes de chamar este adaptador.
 *
 * Consequência que quem opera precisa saber: quem descobrir a URL do webhook
 * consegue injetar mensagem falsa. A mitigação é o token de 32 bytes e a URL
 * aparecer uma vez só, na criação — o mesmo contrato de `dashboard_tokens`. Não
 * há como fazer melhor nesta API, e é por isso que a oficial é a recomendada.
 */

/** Envio de texto da Evolution 2.x. */
const CAMINHO_ENVIO = '/message/sendText'

/** Teto por evento: `MESSAGES_SET` pode vir com lote grande na 1ª sincronização. */
const MAXIMO_POR_EVENTO = 200

interface EventoEvolution {
  event?: string
  instance?: string
  data?: unknown
}

/**
 * `jid` do WhatsApp → E.164.
 *
 * `5511999998888@s.whatsapp.net` é pessoa; `...@g.us` é grupo, e id de grupo não
 * é telefone. Devolver string vazia para grupo é melhor que inventar um número:
 * a resposta sairia para o lugar errado, sem erro nenhum aparecer.
 */
export function telefoneDoJid(jid: string): string {
  if (jid.endsWith('@g.us')) return ''
  const semDominio = jid.split('@')[0] ?? ''
  /* Alguns eventos trazem o aparelho: `5511999998888:12@s.whatsapp.net`. */
  const numero = semDominio.split(':')[0] ?? ''
  const digitos = numero.replace(/\D/g, '')
  if (digitos.length < 8) return ''
  return `+${digitos}`
}

/**
 * O texto de qualquer tipo de mensagem da Evolution.
 *
 * Ela aninha por tipo: `conversation` no texto puro e `extendedTextMessage.text`,
 * `imageMessage.caption`, etc. no resto. Ler só `message.conversation` funciona
 * para texto simples e devolve `undefined` para tudo o mais — que é a maior
 * parte do que um cliente real manda.
 */
export function textoDaMensagem(mensagem: unknown): string | undefined {
  if (!mensagem || typeof mensagem !== 'object') return undefined
  const m = mensagem as Record<string, unknown>

  const direto = primeiroTexto(m['conversation'])
  if (direto) return direto

  for (const chave of [
    'extendedTextMessage',
    'imageMessage',
    'videoMessage',
    'documentMessage',
    'audioMessage',
  ]) {
    const bloco = m[chave]
    if (bloco && typeof bloco === 'object') {
      const b = bloco as Record<string, unknown>
      const texto = primeiroTexto(b['text'], b['caption'])
      if (texto) return texto
    }
  }

  /* Resposta de botão/lista: o texto legível está em `selectedDisplayText`.
     Sem isto, quem responde "Sim" num botão vira conversa vazia. */
  const botoes = m['buttonsResponseMessage'] ?? m['listResponseMessage']
  if (botoes && typeof botoes === 'object') {
    const b = botoes as Record<string, unknown>
    return primeiroTexto(
      b['selectedDisplayText'],
      (b['singleSelectReply'] as Record<string, unknown> | undefined)?.['selectedRowId'],
    )
  }
  return undefined
}

/** Mídia vira referência; o conteúdo não é baixado aqui. */
export function midiaDaMensagem(mensagem: unknown): MensagemNormalizada['midia'] {
  if (!mensagem || typeof mensagem !== 'object') return undefined
  const m = mensagem as Record<string, unknown>
  const saida: NonNullable<MensagemNormalizada['midia']> = []
  const mapa: Record<string, string> = {
    imageMessage: 'imagem',
    videoMessage: 'video',
    audioMessage: 'audio',
    documentMessage: 'documento',
    stickerMessage: 'figurinha',
  }
  for (const [chave, tipo] of Object.entries(mapa)) {
    const bloco = m[chave]
    if (!bloco || typeof bloco !== 'object') continue
    const b = bloco as Record<string, unknown>
    saida.push({
      tipo,
      nome: primeiroTexto(b['fileName']),
      id: primeiroTexto(b['mediaKey']),
    })
  }
  return saida.length ? saida : undefined
}

export const evolution: Provedor = {
  nome: 'evolution',

  /*
   * Sem assinatura a conferir — ver o comentário do módulo. Quem autentica é o
   * segredo na URL, conferido pela rota. Este `return true` é a declaração
   * explícita de que este canal NÃO verifica origem, e não um esquecimento.
   */
  verificar() {
    return true
  },

  normalizar(corpo) {
    const evento = (corpo ?? {}) as EventoEvolution
    const bruto = evento.data
    /* Objeto ou array: a Evolution agrupa `MESSAGES_SET` em lote, e recusar o
       lote faria a primeira sincronização perder histórico. */
    const itens = Array.isArray(bruto) ? bruto : [bruto]
    const saida: MensagemNormalizada[] = []

    for (const item of itens.slice(0, MAXIMO_POR_EVENTO)) {
      if (!item || typeof item !== 'object') continue
      const d = item as Record<string, unknown>

      const chave = d['key'] as Record<string, unknown> | undefined
      if (!chave) continue

      /*
       * `fromMe` marca o que NÓS mandamos. A Evolution devolve no webhook o
       * que o atendente enviou; deixar entrar duplica a conversa e sobe o
       * contador de não lidas sem ninguém ter escrito nada.
       */
      if (chave['fromMe'] === true) continue

      const jid = primeiroTexto(chave['remoteJid'])
      if (!jid) continue
      const de = telefoneDoJid(jid)
      if (!de) continue

      const mensagem = d['message']
      saida.push({
        externo: primeiroTexto(chave['id']),
        de,
        nome: primeiroTexto(d['pushName']),
        texto: textoDaMensagem(mensagem)?.slice(0, 20000),
        /* `messageTimestamp` vem em SEGUNDOS; `dataIso` separa segundos de
           milissegundos pelo tamanho — foi escrito exatamente para isto. */
        em: dataIso(d['messageTimestamp']),
        midia: midiaDaMensagem(mensagem),
      })
    }

    return saida
  },

  async enviar(destino, texto, canal, credencial) {
    /* A URL do servidor não é segredo e fica em `config`; a api key é segredo e
       vem do ambiente pelo `secret_ref`. */
    const base = typeof canal.config['base_url'] === 'string' ? canal.config['base_url'] : ''
    if (!base) return { ok: false, erro: 'Canal sem base_url da Evolution configurada.' }
    if (!base.startsWith('https://')) {
      return {
        ok: false,
        erro: 'A base_url precisa ser https: o texto da conversa e a api key viajam nela.',
      }
    }
    if (!credencial) {
      return { ok: false, erro: 'Canal sem api key (verifique o secret_ref no ambiente).' }
    }

    const instancia = typeof canal.config['instance'] === 'string' ? canal.config['instance'] : ''
    if (!instancia) return { ok: false, erro: 'Canal sem nome de instância configurado.' }

    const numero = destino.replace(/\D/g, '')
    if (numero.length < 8) return { ok: false, erro: 'Destino não é um telefone válido.' }

    const url = `${base.replace(/\/+$/, '')}${CAMINHO_ENVIO}/${encodeURIComponent(instancia)}`

    let resposta: Response
    try {
      resposta = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', apikey: credencial },
        body: JSON.stringify({ number: `${numero}@s.whatsapp.net`, text: texto }),
        signal: AbortSignal.timeout(30_000),
      })
    } catch (e) {
      return { ok: false, erro: `Rede: ${e instanceof Error ? e.message : 'falha'}` }
    }

    if (!resposta.ok) {
      return { ok: false, erro: erroDeEntrega(resposta.status, await resposta.text()) }
    }

    /* O id que sai serve para casar com o que voltaria pelo webhook (que é
       descartado por `fromMe`) e para rastrear entrega. */
    let externo: string | undefined
    try {
      const json = (await resposta.json()) as Record<string, unknown>
      externo = primeiroTexto(
        (json['key'] as Record<string, unknown> | undefined)?.['id'],
        json['messageId'],
      )
    } catch {
      /* corpo vazio é resposta válida em algumas versões da Evolution */
    }
    return { ok: true, externo }
  },
}
