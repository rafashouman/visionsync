# Respostas automáticas

Boas-vindas, aviso fora do horário e respostas por palavra-chave, enviadas pela mesma conexão de [WhatsApp e envios](06-piloto-whatsapp-servidor.md). Tela: **Mensagens → Respostas automáticas**, em `/dashboard/auto-respostas`. Não usa IA e não tem custo por mensagem.

## Ligar com segurança

1. Atualize o CRM e reinicie o worker (`npm run whatsapp:worker`): as regras rodam nele. Recarregue a extensão 0.25.0 antes de usar o envio automático da Agenda, porque versões antigas ainda avisam no horário e podem duplicar o envio.
2. Em **Quem recebe**, deixe **Só os meus números de teste** e informe um celular diferente do conectado.
3. Revise os textos, use **Testar sem enviar** e clique em **Salvar e ligar**.
4. Se aparecer "envios pausados", confira a fila antes de clicar em **Liberar envios**: as mensagens que já estavam nela também saem.
5. Escreva do celular de teste. Salvar de novo recomeça o teste, e as boas-vindas voltam a sair.
6. Desligue as mensagens de saudação e ausência do WhatsApp Business. Elas chegam como mensagem sua: o cliente receberia duas, e o VisionSync entenderia que você já respondeu.
7. Só então amplie para **Contatos** ou **Todo mundo**. Em "Todo mundo", importe antes as conversas pelo plugin: quem não está em Contatos é tratado como novo, inclusive amigos e família.

## Regras

| Situação | O que acontece |
|---|---|
| Número novo, dentro do horário | Boas-vindas, uma vez. Em "Todo mundo", o número entra em Contatos como lead. |
| Fora do horário | Aviso, uma vez por período fechado. Substitui as boas-vindas. `{volta}` vira "amanhã às 09:00". |
| Palavra-chave | Palavra ou frase inteira, sem diferenciar acentos. Vale a primeira regra da lista. Não se repete para a pessoa por 6 horas. Junta-se à saudação em uma mensagem só. |
| Você respondeu | Silêncio pelo tempo escolhido (padrão: 60 minutos), pelo celular, WhatsApp Web ou CRM. Uma resposta ainda na fila é cancelada. Reagir com emoji não conta. |
| Contato bloqueado ou que pediu para parar | Nada é enviado. |
| Mensagem com mais de 10 minutos | Nada é enviado, para não responder fora de contexto depois de uma queda. |
| Grupos, listas, canais e status | Ignorados. |

Resposta automática não conta como atendimento: o cliente segue em "Esperam sua resposta". Com o WhatsApp conectado, o menu avisa quando alguém passa do tempo escolhido, dentro das últimas 72 horas. **Resolvida** tira a conversa da lista até a pessoa escrever de novo.

## Dados e código

- `wa_connections.autoReply` guarda a configuração, separada de `config`, para uma tela não apagar a outra.
- `wa_chats` guarda somente número e horários (última mensagem, última resposta humana, último aviso e última palavra-chave). Expira 180 dias após a última atividade. O conteúdo recebido não é gravado.
- Campos opcionais novos, sem migração: `Contact.waHandledAt` e `Reminder.autoSend`.
- `src/lib/whatsapp/auto-reply.ts` decide a resposta e é usado pelo worker e pelo simulador da tela. `inbox.ts` trata mensagens recebidas e enviadas. `engine.ts` transmite.
- Celulares brasileiros são reconhecidos com e sem o nono dígito, e a resposta vai para o número que o WhatsApp informou.

## Limites

- A conexão não é oficial e pode ser restringida pelo WhatsApp. Responder a quem escreveu é o uso de menor risco, mas não é isento.
- Feriados não são reconhecidos. O horário é sempre o de Brasília.
- Não há menu, IA nem transferência entre atendentes: são as próximas etapas.
- Os testes automatizados usam banco temporário e transporte simulado. A resposta em uma conta real depende do teste acompanhado descrito acima.
