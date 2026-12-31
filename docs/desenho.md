# Decisões de desenho

## Base

- TypeScript sobre Node 24+, SDK oficial do MCP, sem framework web, testes com
  `node:test`. SQLite do próprio Node. Versões exatas no lockfile.
- O token em `/mcp` é obrigatório mesmo em loopback: outros programas do mesmo
  computador não ganham acesso de graça.
- Fora do loopback é preciso `PUBLIC_URL=https://…`. O servidor não consegue
  provar que o proxy existe. A exceção é o Docker Compose, que escuta em
  `0.0.0.0` dentro do contêiner e publica a porta só em `127.0.0.1`.

## Painel e senha

- Painel em porta separada, só local, com chave que o assistente não conhece.
- Senha cifrada com AES-256-GCM, amarrada aos dados da conta: trocar o servidor
  direto no banco invalida a senha em vez de enviá-la a outro lugar.
- A chave-mestra vem do ambiente, fora do banco.
- Só salva se IMAP e SMTP passarem, com TLS ou STARTTLS e certificado conferido.
- Senha recusada não é repetida: o assistente fica bloqueado até um novo teste.

## Caixa

- Leitura abre a pasta só para leitura. Uma conexão por vez.
- Mover exige `MOVE` ou `UIDPLUS` (sem eles seria preciso um `EXPUNGE` geral) e a
  `UIDVALIDITY` vista na busca. Depois de mover, confere o que saiu e o que
  chegou.
- Lixeira e spam são recusados pelo mover comum. A lixeira tem ferramenta própria,
  que exige aprovação; spam e quarentena nunca são destino. Não há exclusão
  permanente.
- Cada ação fica presa ao cadastro do momento do pedido: se ele mudar antes de
  rodar, é recusada. Limite: um pedido novo com `uid` de uma busca anterior à
  troca só é barrado pela `UIDVALIDITY` da pasta.

## Envio

- O assistente só prepara; o dono envia no painel.
- A pendência é imutável, cifrada, de uso único, expira em 30 minutos e perde o
  corpo ao se encerrar. No máximo 10.
- Caracteres invisíveis são recusados e endereços são só ASCII: o painel precisa
  mostrar o que de fato sai.
- Uma tentativa. Se a conexão cair depois de o corpo sair, o estado é `incerto` e
  nada é reenviado.
- Em resposta, os destinatários são sempre explícitos, nunca o `Reply-To` do
  remetente.

## Limites conhecidos

- Ainda não conferido num provedor real: busca com acento e anexos grandes.
- No UOL, o envio deixa uma única cópia em Itens Enviados. Um provedor que já
  guarde a própria cópia mostraria duas.
- Anexos de texto podem chegar convertidos para UTF-8.
- O painel não tem botão de sair; host com `_` ou IPv6 é recusado.
