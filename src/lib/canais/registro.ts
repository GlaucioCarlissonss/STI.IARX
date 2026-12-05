import { bitrix24 } from './bitrix24'
import { email } from './email'
import { evolution } from './evolution'
import { n8n } from './n8n'
import { whatsapp } from './whatsapp'
import type { Provedor } from './tipos'

/**
 * De `kind` para adaptador.
 *
 * O mapa é exaustivo por tipo (`Record<Kind, Provedor>`), então acrescentar um
 * tipo em `channels.kind` sem escrever o adaptador **não compila**. É a trava que
 * impede um canal de ser criado no banco e descoberto em produção como "não faz
 * nada": o tipo novo no CHECK da migração e o adaptador novo aqui andam juntos ou
 * o build quebra.
 *
 * ## Dois WhatsApp, de propósito
 *
 * `whatsapp` é a Cloud API oficial da Meta; `evolution` é a Evolution API
 * (Baileys, não-oficial), escolhida pelo dono do produto. São dois integradores
 * diferentes atrás do mesmo nome de produto — ver o cabeçalho de cada adaptador.
 * Quem cadastra canal escolhe qual usar, e trocar é mudar o `kind` da linha:
 * nenhum dos dois depende do outro para funcionar.
 */
import type { TipoDeCanal } from './rotulos'

export type { TipoDeCanal }

const PROVEDORES: Record<TipoDeCanal, Provedor> = {
  whatsapp,
  evolution,
  email,
  bitrix24,
  n8n,
}

export function provedorDoCanal(kind: string): Provedor | null {
  return PROVEDORES[kind as TipoDeCanal] ?? null
}
