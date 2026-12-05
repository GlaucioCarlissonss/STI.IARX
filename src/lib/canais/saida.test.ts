import { describe, expect, it } from 'vitest'
import {
  drenarSaidaDosCanais,
  proximaTentativa,
  MAXIMO_DE_TENTATIVAS,
  type ClienteDaSaida,
  type LinhaReservada,
  type ContextoDaSaida,
} from './saida'

/**
 * A drenagem é o ponto onde um erro custa caro de dois jeitos opostos: marcar
 * como enviada uma resposta que não saiu (o atendente acha que respondeu e o
 * cliente continua esperando), ou reenviar uma que já saiu — e no WhatsApp cada
 * reenvio é uma mensagem que a pessoa recebe E uma conversa que a Meta cobra.
 *
 * ## Por que o adaptador é o REAL, com `fetch` stubado
 *
 * O mapa de `registro.ts` é fixo (`Record<TipoDeCanal, Provedor>`) e não aceita
 * troca em tempo de execução — o que é bom, porque é ele que garante que um tipo
 * de canal sem adaptador não compila. Em vez de contornar isso com um registro
 * falso (que não existia, e por isso este arquivo não compilava), o teste usa o
 * adaptador de verdade e intercepta `fetch`: assim ele prova o caminho real de
 * `enviar`, e não um dublê.
 *
 * ## O que este arquivo prova, e o que não prova
 *
 * Prova: que `drenarSaidaDosCanais` usa a reserva (e não relê a fila), que dois
 * drenos concorrentes entregam cada mensagem uma vez, e o que acontece com canal
 * pausado, tipo sem adaptador e falha do provedor.
 *
 * NÃO prova a atomicidade do SQL — isso é da migração 0066, e foi provado em
 * Postgres de verdade (PGlite, com as 66 migrações aplicadas): dois drenos
 * concorrentes reservam 5 e 0, zero repetidas. O `bancoFalso` abaixo imita essa
 * garantia, de propósito: um teste com banco simulado que "funcionasse" sem
 * `skip locked` estaria provando a simulação, não o sistema.
 */

interface LinhaComEstado extends LinhaReservada {
  status: string
}

function bancoFalso(iniciais: LinhaReservada[]) {
  const enviadas: string[] = []
  const estado = new Map<string, LinhaComEstado>(
    iniciais.map((l) => [l.id, { ...l, status: 'na_fila' }]),
  )

  const cliente: ClienteDaSaida = {
    async devolverOrfas() {
      return 0
    },

    async reservar(limite) {
      /* Imita `update ... where status='na_fila' for update skip locked`: o que
         já foi reservado sai do filtro, e o segundo dreno não o enxerga. */
      const livres = [...estado.values()].filter((l) => l.status === 'na_fila')
      const pegas = livres.slice(0, limite)
      for (const p of pegas) {
        p.status = 'enviando'
        p.attempts += 1
      }
      return pegas.map((p) => ({ ...p }))
    },

    async contexto(ids) {
      const m = new Map<string, ContextoDaSaida>()
      for (const id of ids) {
        m.set(id, {
          conversa: { contato: { external_id: '+5511999998888' } },
          canal: {
            kind: 'n8n',
            status: 'ativo',
            /* URL https: o adaptador recusa http, porque o texto da conversa
               viaja nela. Sem ela, todo envio cairia em "sem URL de saída" e o
               teste de reserva não provaria nada sobre envio. */
            config: { url: 'https://saida.exemplo.com/hook' },
            secret_ref: null,
          },
        })
      }
      return m
    },

    async confirmarEnvio(id) {
      const l = estado.get(id)!
      l.status = 'enviada'
      enviadas.push(id)
    },

    async confirmarFalha(id, d) {
      const l = estado.get(id)!
      l.status = d.desistiu ? 'falhou' : 'na_fila'
      l.attempts = d.attempts
    },
  }

  return { cliente, enviadas, estado }
}

const linha = (id: string, body = 'oi'): LinhaReservada => ({
  id,
  channel_id: 'c1',
  conversation_id: 'v1',
  body,
  attempts: 0,
})

describe('drenarSaidaDosCanais — a reserva impede envio duplo', () => {
  it('dois drenos concorrentes enviam CADA mensagem uma vez', async () => {
    /*
     * ESTE é o teste do defeito que a migração 0066 corrige.
     *
     * O desenho antigo (SELECT, envia, depois UPDATE) produzia 3 envios
     * duplicados com 3 mensagens na fila e dois drenos concorrentes — medido em
     * Postgres, não deduzido. Se alguém voltar a ler a fila antes de reservar,
     * este teste falha com 6 envios.
     */
    const falso = bancoFalso([linha('a'), linha('b'), linha('c')])
    let envios = 0
    const original = globalThis.fetch
    globalThis.fetch = (async () => {
      envios += 1
      return new Response('{}', { status: 200 })
    }) as typeof fetch

    try {
      const [r1, r2] = await Promise.all([
        drenarSaidaDosCanais(falso.cliente, 50),
        drenarSaidaDosCanais(falso.cliente, 50),
      ])

      expect(envios).toBe(3)
      expect(r1.enviadas + r2.enviadas).toBe(3)
      expect(falso.enviadas.sort()).toEqual(['a', 'b', 'c'])
    } finally {
      globalThis.fetch = original
    }
  })

  it('fila vazia é caso normal, não erro, e não busca contexto', async () => {
    let buscouContexto = false
    const cliente: ClienteDaSaida = {
      async devolverOrfas() {
        return 0
      },
      async reservar() {
        return []
      },
      async contexto() {
        buscouContexto = true
        return new Map()
      },
      async confirmarEnvio() {},
      async confirmarFalha() {},
    }
    expect(await drenarSaidaDosCanais(cliente)).toEqual({ enviadas: 0, falhas: 0, puladas: 0 })
    expect(buscouContexto).toBe(false)
  })

  it('canal PAUSADO volta para a fila e NÃO gasta tentativa', async () => {
    /*
     * A distinção que importa. Contar como falha gastaria as cinco tentativas
     * durante a pausa, e as respostas seriam dadas como perdidas sem ninguém ter
     * errado — justamente quando alguém pausou o canal de propósito.
     *
     * Mas a linha JÁ FOI RESERVADA, então ela não pode ficar em `enviando`: volta
     * agora, com `attempts` desfeito.
     */
    const falso = bancoFalso([linha('a')])
    const original = falso.cliente.contexto
    falso.cliente.contexto = async (ids) => {
      const m = await original.call(falso.cliente, ids)
      for (const [, v] of m) if (v.canal) v.canal.status = 'pausado'
      return m
    }

    const r = await drenarSaidaDosCanais(falso.cliente, 50)
    expect(r).toEqual({ enviadas: 0, falhas: 0, puladas: 1 })
    expect(falso.estado.get('a')!.status).toBe('na_fila')
    expect(falso.estado.get('a')!.attempts).toBe(0)
  })

  it('tipo sem adaptador falha de uma vez, com o motivo escrito', async () => {
    const falso = bancoFalso([linha('a')])
    const original = falso.cliente.contexto
    falso.cliente.contexto = async (ids) => {
      const m = await original.call(falso.cliente, ids)
      for (const [, v] of m) if (v.canal) v.canal.kind = 'telegram'
      return m
    }

    const r = await drenarSaidaDosCanais(falso.cliente, 50)
    expect(r.falhas).toBe(1)
    expect(falso.estado.get('a')!.status).toBe('falhou')
  })

  it('conversa sem contato falha explicando que não há para quem enviar', async () => {
    const falso = bancoFalso([linha('a')])
    const original = falso.cliente.contexto
    falso.cliente.contexto = async (ids) => {
      const m = await original.call(falso.cliente, ids)
      for (const [, v] of m) v.conversa = null
      return m
    }

    const r = await drenarSaidaDosCanais(falso.cliente, 50)
    expect(r.falhas).toBe(1)
    expect(falso.estado.get('a')!.status).toBe('falhou')
  })

  it('erro do provedor volta para a fila até a quinta, e então desiste', async () => {
    const falso = bancoFalso([linha('a')])
    let n = 0
    const original = globalThis.fetch
    globalThis.fetch = (async () => {
      n += 1
      return new Response('fora do ar', { status: 500 })
    }) as typeof fetch

    try {
      for (let i = 1; i <= MAXIMO_DE_TENTATIVAS; i++) {
        await drenarSaidaDosCanais(falso.cliente, 50)
        if (i < MAXIMO_DE_TENTATIVAS) {
          expect(falso.estado.get('a')!.status).toBe('na_fila')
        }
      }
      expect(n).toBe(MAXIMO_DE_TENTATIVAS)
      expect(falso.estado.get('a')!.status).toBe('falhou')
    } finally {
      globalThis.fetch = original
    }
  })
})

describe('devolução de reservas órfãs', () => {
  it('chama devolverOrfas ANTES de reservar', async () => {
    const ordem: string[] = []
    const cliente: ClienteDaSaida = {
      async devolverOrfas() {
        ordem.push('orfa')
        return 2
      },
      async reservar() {
        ordem.push('reserva')
        return []
      },
      async contexto() {
        return new Map()
      },
      async confirmarEnvio() {},
      async confirmarFalha() {},
    }
    await drenarSaidaDosCanais(cliente)
    expect(ordem).toEqual(['orfa', 'reserva'])
  })

  it('falha na devolução NÃO impede o envio', async () => {
    /* Se a migração 0066 ainda não foi aplicada, a função não existe. A fila
       deve continuar entregando o que consegue em vez de parar inteira. */
    const falso = bancoFalso([linha('a')])
    let envios = 0
    const original = globalThis.fetch
    globalThis.fetch = (async () => {
      envios += 1
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    falso.cliente.devolverOrfas = async () => {
      throw new Error('function channel_devolver_reservas_orfas does not exist')
    }

    try {
      const r = await drenarSaidaDosCanais(falso.cliente, 50)
      expect(r.enviadas).toBe(1)
      expect(envios).toBe(1)
    } finally {
      globalThis.fetch = original
    }
  })
})

describe('proximaTentativa', () => {
  it('cresce ao quadrado e tem teto de uma hora', () => {
    /*
     * Além do motivo de sempre (não martelar um provedor fora do ar), aqui há um
     * específico: a Meta aplica limite de requisições por número, e um laço
     * apertado contra erro persistente consome a cota que as mensagens boas
     * precisariam.
     */
    const minutos = (n: number) => Math.round((proximaTentativa(n).getTime() - Date.now()) / 60_000)
    expect(minutos(1)).toBe(1)
    expect(minutos(3)).toBe(9)
    expect(minutos(100)).toBe(60)
  })
})
