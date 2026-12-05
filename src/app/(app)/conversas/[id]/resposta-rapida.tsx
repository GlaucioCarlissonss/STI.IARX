'use client'

import { useActionState, useEffect, useRef } from 'react'
import { SubmitButton } from '@/components/action-form'
import { ErrorNote } from '@/components/ui'
import type { ActionState } from '@/lib/actions/estado'
import { responderNaConversa } from './actions'

/**
 * O balão de chat da conversa.
 *
 * ## Ele parece um app de mensagem, e não é um caminho novo
 *
 * Digitar aqui é digitar no chamado: a ação grava um comentário público e a
 * trigger da migração 0034 enfileira a saída. A tela do chamado continua
 * funcionando igual e não há duas filas — a decisão de arquitetura ("toda
 * conversa é um chamado") segue de pé. O que muda é onde a pessoa digita, e isso
 * importa para quem passa o dia atendendo no WhatsApp.
 *
 * ## O campo limpa só quando deu certo
 *
 * `reset()` do formulário apaga tudo que foi digitado. Chamá-lo antes de saber o
 * resultado apagaria uma resposta longa por causa de uma falha de rede, e a
 * pessoa não teria como recuperar o texto. Por isso o `reset` está no efeito que
 * observa `success`, nunca antes.
 *
 * ## Enter envia, Shift+Enter quebra linha
 *
 * É o que a mão espera de um campo de conversa. Num `<textarea>` o Enter quebra
 * linha por padrão; trocar isso sem preservar o Shift tiraria o parágrafo de
 * quem escreve mensagem longa.
 */
export function RespostaRapida({
  conversationId,
  desabilitado,
  motivo,
}: {
  conversationId: string
  desabilitado: boolean
  motivo?: string
}) {
  const [state, formAction] = useActionState<ActionState, FormData>(responderNaConversa, {})
  const formulario = useRef<HTMLFormElement>(null)

  useEffect(() => {
    if (state.success) formulario.current?.reset()
  }, [state.success])

  if (desabilitado) {
    return (
      <div className="mt-4 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] p-3">
        <p className="text-sm text-[var(--color-ink-2)]">
          {motivo ?? 'Este canal não permite responder daqui.'}
        </p>
      </div>
    )
  }

  return (
    <form
      action={formAction}
      ref={formulario}
      className="mt-4 border-t border-[var(--color-border)] pt-3"
    >
      <input type="hidden" name="conversation_id" value={conversationId} />

      <label htmlFor="resposta" className="sr-only">
        Responder no canal
      </label>
      <textarea
        id="resposta"
        name="body"
        rows={3}
        required
        maxLength={8000}
        placeholder="Escreva a resposta…  (Enter envia · Shift+Enter quebra linha)"
        className="w-full resize-y rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5 text-sm text-[var(--color-ink)] focus:outline-none focus:ring-2 focus:ring-[var(--color-brand)]/40"
        onKeyDown={(e) => {
          /* Enter sem Shift envia. `requestSubmit` dispara a ação do formulário
             como se o botão tivesse sido clicado — inclusive a validação do
             campo `required`, que um `submit()` direto pularia. */
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            e.currentTarget.form?.requestSubmit()
          }
        }}
      />

      <div className="mt-2 flex items-center justify-between gap-3">
        <p className="text-xs text-[var(--color-ink-3)]">
          Vai como comentário público no chamado e sai pelo canal.
        </p>
        <SubmitButton pendingLabel="Enviando…">Enviar</SubmitButton>
      </div>

      {state.error && (
        <div className="mt-3">
          <ErrorNote>{state.error}</ErrorNote>
        </div>
      )}
      {state.success && (
        <p role="status" className="mt-2 text-xs text-[var(--color-ok-ink)]">
          {state.success} Se falhar na entrega, o motivo aparece na mensagem.
        </p>
      )}
    </form>
  )
}
