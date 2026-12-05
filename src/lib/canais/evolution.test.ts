import { describe, expect, it } from 'vitest'
import { evolution, resumoDaMidia, telefoneDoJid, textoDaMensagem } from './evolution'
import type { CanalResolvido } from './tipos'

/**
 * O adaptador da Evolution, testado contra o que ela realmente manda.
 *
 * Os formatos abaixo seguem o que a Evolution 2.x entrega em `MESSAGES_UPSERT`,
 * incluindo os casos que quebram um adaptador ingênuo: mensagem nossa voltando,
 * grupo, resposta de botão, evento de status e mensagem só de mídia.
 *
 * O que NÃO foi testado aqui, e está escrito para não ser confundido com
 * cobertura: a chamada HTTP real de `enviar` (só os caminhos de recusa, que não
 * tocam a rede). Não há servidor Evolution neste ambiente, e um teste com `fetch`
 * mockado provaria o mock, não a Evolution.
 */

const canal: CanalResolvido = {
  kind: 'evolution',
  status: 'ativo',
  config: {},
  secret_ref: null,
}

function evento(data: unknown) {
  return { event: 'MESSAGES_UPSERT', instance: 'teste', data }
}

describe('telefoneDoJid', () => {
  it('converte jid de pessoa em E.164', () => {
    expect(telefoneDoJid('5511987654321@s.whatsapp.net')).toBe('+5511987654321')
  })

  it('descarta o aparelho que vem depois dos dois-pontos', () => {
    /* Alguns eventos trazem `5511999998888:12@s.whatsapp.net`. Sem cortar, o
       telefone sai com os dígitos do aparelho colados no fim. */
    expect(telefoneDoJid('5511999998888:12@s.whatsapp.net')).toBe('+5511999998888')
  })

  it('devolve vazio para grupo: id de grupo não é telefone', () => {
    expect(telefoneDoJid('120363123456789@g.us')).toBe('')
  })

  it('devolve vazio para jid curto demais', () => {
    expect(telefoneDoJid('123@s.whatsapp.net')).toBe('')
  })
})

describe('textoDaMensagem', () => {
  it('lê texto simples', () => {
    expect(textoDaMensagem({ conversation: 'bom dia' })).toBe('bom dia')
  })

  it('lê a legenda de imagem', () => {
    expect(textoDaMensagem({ imageMessage: { caption: 'segue o recibo' } })).toBe('segue o recibo')
  })

  it('lê resposta de botão pelo texto exibido', () => {
    /* Sem isto, quem responde "Sim" num botão vira conversa vazia. */
    expect(textoDaMensagem({ buttonsResponseMessage: { selectedDisplayText: 'Sim' } })).toBe('Sim')
  })

  it('devolve undefined para mídia sem legenda', () => {
    expect(textoDaMensagem({ imageMessage: { fileName: 'a.jpg' } })).toBeUndefined()
  })
})

describe('resumoDaMidia', () => {
  it('um anexo', () => {
    expect(resumoDaMidia([{ tipo: 'imagem' }])).toBe('[foto]')
  })

  it('vários anexos contados', () => {
    expect(resumoDaMidia([{ tipo: 'imagem' }, { tipo: 'audio' }])).toBe('[2 anexos: foto, áudio]')
  })

  it('sem mídia não gera resumo', () => {
    expect(resumoDaMidia(undefined)).toBeUndefined()
  })
})

describe('evolution.normalizar', () => {
  it('converte mensagem de pessoa em mensagem normalizada', () => {
    const saida = evolution.normalizar(
      evento({
        key: { remoteJid: '5511987654321@s.whatsapp.net', fromMe: false, id: 'ABC123' },
        pushName: 'Glaucio',
        message: { conversation: 'bom dia' },
        messageTimestamp: 1764880000,
      }),
      canal,
    )
    expect(saida).toHaveLength(1)
    expect(saida[0]).toMatchObject({
      externo: 'ABC123',
      de: '+5511987654321',
      nome: 'Glaucio',
      texto: 'bom dia',
    })
    /* `messageTimestamp` vem em segundos; o carimbo tem de sair em ISO. */
    expect(saida[0].em).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('descarta a mensagem que NÓS enviamos', () => {
    /* A Evolution devolve no webhook o que o próprio atendente enviou. Se
       entrar, a conversa ganha cópia de tudo e o contador de não lidas sobe
       sozinho. */
    const saida = evolution.normalizar(
      evento({
        key: { remoteJid: '5511987654321@s.whatsapp.net', fromMe: true, id: 'X' },
        message: { conversation: 'resposta do atendente' },
        messageTimestamp: 1764880000,
      }),
      canal,
    )
    expect(saida).toHaveLength(0)
  })

  it('descarta mensagem de grupo', () => {
    const saida = evolution.normalizar(
      evento({
        key: { remoteJid: '120363123456789@g.us', fromMe: false, id: 'G' },
        message: { conversation: 'oi grupo' },
        messageTimestamp: 1764880000,
      }),
      canal,
    )
    expect(saida).toHaveLength(0)
  })

  it('trata evento de status como zero mensagens, não como erro', () => {
    expect(
      evolution.normalizar({ event: 'MESSAGES_UPDATE', data: { key: {} } }, canal),
    ).toHaveLength(0)
  })

  it('aceita lote (MESSAGES_SET)', () => {
    const saida = evolution.normalizar(
      evento([
        {
          key: { remoteJid: '5511955556666@s.whatsapp.net', fromMe: false, id: 'A' },
          message: { conversation: 'um' },
          messageTimestamp: 1764880300,
        },
        {
          key: { remoteJid: '5511955556666@s.whatsapp.net', fromMe: false, id: 'B' },
          message: { conversation: 'dois' },
          messageTimestamp: 1764880400,
        },
      ]),
      canal,
    )
    expect(saida).toHaveLength(2)
    expect(saida.map((m) => m.texto)).toEqual(['um', 'dois'])
  })

  it('leva a mídia como referência, sem baixar o conteúdo', () => {
    const saida = evolution.normalizar(
      evento({
        key: { remoteJid: '5511911112222@s.whatsapp.net', fromMe: false, id: 'IMG1' },
        message: {
          imageMessage: { caption: 'comprovante', fileName: 'recibo.jpg', mediaKey: 'mk1' },
        },
        messageTimestamp: 1764880100,
      }),
      canal,
    )
    expect(saida[0].midia).toEqual([{ tipo: 'imagem', nome: 'recibo.jpg', id: 'mk1' }])
  })

  it('foto sem legenda chega como resumo, não como mensagem vazia', () => {
    /* Defeito encontrado na revisão de 05/12: só-mídia chegava ao chamado como
       "(mensagem sem texto)", e o atendente não sabia que existia anexo. */
    const saida = evolution.normalizar(
      evento({
        key: { remoteJid: '5511911112222@s.whatsapp.net', fromMe: false, id: 'IMG2' },
        message: { imageMessage: { fileName: 'recibo.jpg' } },
        messageTimestamp: 1764880100,
      }),
      canal,
    )
    expect(saida[0].texto).toBe('[foto (recibo.jpg)]')
  })

  it('áudio sem legenda chega como [áudio]', () => {
    const saida = evolution.normalizar(
      evento({
        key: { remoteJid: '5511911112222@s.whatsapp.net', fromMe: false, id: 'AUD' },
        message: { audioMessage: { seconds: 9 } },
        messageTimestamp: 1764880100,
      }),
      canal,
    )
    expect(saida[0].texto).toBe('[áudio]')
  })

  it('texto com anexo: o texto ganha, e a mídia continua indo', () => {
    const saida = evolution.normalizar(
      evento({
        key: { remoteJid: '5511911112222@s.whatsapp.net', fromMe: false, id: 'IMG3' },
        message: { imageMessage: { caption: 'olha isso', fileName: 'a.jpg' } },
        messageTimestamp: 1764880100,
      }),
      canal,
    )
    expect(saida[0].texto).toBe('olha isso')
    expect(saida[0].midia).toHaveLength(1)
  })

  it('DESCARTA mensagem sem id do provedor', () => {
    /* Defeito encontrado na revisão de 05/12: o índice único da ingestão é
       PARCIAL (`where external_id is not null`), então mensagem sem id entra e,
       na reentrega do webhook, entra de novo — o cliente lê a mesma pergunta
       duas vezes no chamado. */
    const saida = evolution.normalizar(
      evento({
        key: { remoteJid: '5511911112222@s.whatsapp.net', fromMe: false },
        message: { conversation: 'sem id' },
        messageTimestamp: 1764880100,
      }),
      canal,
    )
    expect(saida).toHaveLength(0)
  })

  it('não verifica assinatura: a Evolution não assina (autentica pela URL)', () => {
    /* Documentado no módulo. O teste existe para que ninguém "melhore" isto para
       exigir um HMAC que a Evolution não manda, e o canal parasse de receber. */
    expect(evolution.verificar(new Uint8Array(), new Headers(), canal)).toBe(true)
  })
})

describe('evolution.enviar — recusas que não tocam a rede', () => {
  it('recusa canal sem base_url', async () => {
    const r = await evolution.enviar('+5511999998888', 'oi', canal, 'chave')
    expect(r.ok).toBe(false)
    expect(!r.ok && r.erro).toContain('base_url')
  })

  it('recusa base_url http', async () => {
    const r = await evolution.enviar(
      '+5511999998888',
      'oi',
      { ...canal, config: { base_url: 'http://x.com' } },
      'chave',
    )
    expect(!r.ok && r.erro).toMatch(/https/)
  })

  it('recusa canal sem credencial', async () => {
    const r = await evolution.enviar(
      '+5511999998888',
      'oi',
      { ...canal, config: { base_url: 'https://evo.exemplo.com', instance: 'inst' } },
      null,
    )
    expect(!r.ok && r.erro).toMatch(/api key/)
  })

  it('recusa canal sem instância', async () => {
    const r = await evolution.enviar(
      '+5511999998888',
      'oi',
      { ...canal, config: { base_url: 'https://evo.exemplo.com' } },
      'chave',
    )
    expect(!r.ok && r.erro).toMatch(/instância/)
  })

  it('recusa destino que não é telefone', async () => {
    const r = await evolution.enviar(
      'abc',
      'oi',
      { ...canal, config: { base_url: 'https://evo.exemplo.com', instance: 'inst' } },
      'chave',
    )
    expect(!r.ok && r.erro).toMatch(/telefone/)
  })
})
