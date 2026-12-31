const MESSAGES = {
  sem_conta: 'Nenhuma caixa cadastrada. Peça ao dono para cadastrá-la no painel local.',
  bloqueado: 'O provedor recusou a senha antes, então não vamos tentar de novo. Peça ao dono para testar a conexão no painel local.',
  caixa_mudou: 'O cadastro da caixa mudou antes de a ação terminar. Nada foi feito na caixa nova. Faça a busca de novo.',
  segredo: 'Não foi possível decifrar a senha guardada. Peça ao dono para cadastrar a caixa de novo no painel.',
  pasta: 'Pasta não encontrada. Use listar_pastas para ver os nomes.',
  nao_encontrado: 'E-mail não encontrado nessa pasta. Faça a busca de novo.',
  nao_e_anexo: 'Essa parte não é um anexo do e-mail. Use ler_email para ver os anexos.',
  grande: 'Anexo maior que 5 MB: abra pelo webmail.',
  demorou: 'O servidor de e-mail demorou demais. Se você estava movendo ou marcando, confira a pasta antes de repetir.',
  mudou: 'A pasta mudou no servidor. Faça a busca de novo antes de alterar.',
  sem_mover: 'Esse servidor não permite mover e-mails com segurança. Faça pelo webmail.',
  precisa_aprovacao: 'Mover para lixeira ou spam é apagar. Para a lixeira use mover_para_lixeira, que exige a aprovação do dono.',
  sem_aprovacao: 'Nada foi movido. Mostre ao dono a lista exata (remetente, assunto, data) e só chame de novo com "aprovado": true depois do ok dele.',
  sem_lixeira: 'Não achei a pasta de lixeira. Nada foi movido.',
  muitas_pendencias: 'Já há 10 envios pendentes. Peça ao dono para enviar ou descartar no painel.',
  sem_assunto: 'Informe o assunto.',
  envio_desconhecido: 'Envio não encontrado.',
  mesma_pasta: 'O e-mail já está nessa pasta.',
  mover_incompleto: 'O servidor não concluiu a ação. Confira as duas pastas antes de repetir (pode haver cópia).',
  sem_arquivo: 'Não achei uma pasta de arquivo. Use mover_email informando o destino.',
  sem_rascunhos: 'Não achei a pasta de rascunhos.',
  ocupado: 'A caixa está ocupada com outras ações. Nada foi feito; tente de novo em instantes.',
  falha_escrita: 'O servidor recusou a alteração.',
} as const;

/** Erro com mensagem nossa, segura para mostrar ao assistente. */
export class MailError extends Error {
  constructor(readonly code: string, message: string = MESSAGES[code as keyof typeof MESSAGES]) {
    super(message);
  }
}
