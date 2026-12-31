# Easy SMTP/IMAP-MCP

Servidor MCP que você roda no seu próprio computador (ou servidor) para o seu
assistente de IA trabalhar com a sua caixa de e-mail IMAP/SMTP. O assistente lê,
organiza e prepara envios. **Só você envia**, num painel que fica com você.

> **Leia antes de usar**
>
> - **Licença [PolyForm Noncommercial 1.0.0](LICENSE): só para uso pessoal e não
>   comercial** (a licença também cobre ONGs, ensino, pesquisa e órgãos públicos;
>   vale o texto dela). Uso comercial só com autorização do autor. Não é uma
>   licença de "código aberto".
> - Fornecido **sem garantia**, **por sua conta e risco** e **sem suporte
>   garantido**.
> - Ele dá a um assistente de IA acesso à sua caixa de e-mail: leia os
>   [riscos](#riscos) antes de ligar.

Versão 0.1.0.

## Compatibilidade

**Validado numa caixa real do UOL**, incluindo um envio aprovado no painel, com
uma única cópia em Itens Enviados. Outros provedores de IMAP/SMTP devem
funcionar, com estas ressalvas:

- O conector fala IMAP e SMTP padrão, com conexão segura obrigatória. Serve para
  provedores que oferecem IMAP/SMTP com TLS ou STARTTLS e login com usuário e
  senha.
- O Outlook/Microsoft 365 exige login moderno e não funciona com este conector.
- O Gmail recusa a senha comum da conta nesse acesso; uma senha de app (que exige
  verificação em duas etapas) pode funcionar, mas não foi testada.
- Cada provedor tem suas manias: os nomes das pastas de enviados, lixeira e spam
  variam, e alguns já guardam cópia do enviado, o que duplicaria a cópia salva
  pelo conector. Confira no primeiro envio.
- Uma caixa por instalação. Duas caixas pedem duas instalações (em pastas e
  portas diferentes), cada uma com suas chaves.

## Antes de começar

Você precisa de:

- uma caixa de e-mail com IMAP e SMTP ativados (no UOL, fica nas configurações do
  webmail), com conexão segura (TLS ou STARTTLS);
- um assistente que fale MCP por HTTP e permita enviar o cabeçalho
  `Authorization`;
- `git`, `openssl` e **Docker com Compose** (recomendado) **ou** Node 24 ou mais novo.

Os comandos abaixo são para macOS e Linux.

## Instalar

### 1. Baixar e criar as chaves

```sh
git clone https://github.com/pedrozf1983/easy-smtp-imap-mcp.git
cd easy-smtp-imap-mcp
cp .env.example .env
chmod 600 .env
openssl rand -hex 32   # rode 3 vezes
```

Abra o `.env` e cole um valor **diferente** em cada uma:

| Chave | Para quê | Quem pode conhecer |
|---|---|---|
| `MCP_TOKEN` | O assistente usa para falar com o conector | você e o assistente |
| `ADMIN_TOKEN` | Entrar no painel e aprovar envios | **só você** |
| `MASTER_KEY` | Cifrar a senha da caixa | **só você** |

Os valores de exemplo são recusados de propósito.

### 2a. Subir com Docker (recomendado)

Com o Docker ligado:

```sh
docker compose up -d --build --wait  # espera o conector ficar saudável
curl http://127.0.0.1:8765/healthz   # deve responder {"status":"ok"}
curl -i -X POST http://127.0.0.1:8765/mcp   # deve recusar: 401
```

As duas portas ficam presas ao próprio computador. Ver os registros:
`docker compose logs`. Parar: `docker compose down`.

### 2b. Ou rodar direto com Node

```sh
npm ci --ignore-scripts
npm run build
npm start              # lê o .env; deixe a janela aberta
```

Em outro terminal, confira:

```sh
curl http://127.0.0.1:8765/healthz   # deve responder {"status":"ok"}
curl -i -X POST http://127.0.0.1:8765/mcp   # deve recusar: 401
```

Os dados ficam na pasta `data/`. Se o `.env` disser `DATA_DIR`, confira que só
você lê essa pasta: permissões de pasta que já existe não são alteradas.

### 3. Cadastrar a caixa

1. Abra `http://localhost:8766` e entre com o `ADMIN_TOKEN`.
2. Preencha e-mail e senha. Os servidores do UOL já vêm preenchidos; para outro
   provedor, troque servidor, porta e segurança.
3. Clique em **Testar e salvar**. Só salva se IMAP e SMTP passarem.

Se a senha for recusada, o conector não fica tentando: corrija e teste de novo.
Seu provedor pode exigir uma "senha de aplicativo"; use-a se for o caso.

### 4. Conectar o assistente

- Endereço: `http://127.0.0.1:8765/mcp` (transporte HTTP "streamable")
- Cabeçalho: `Authorization: Bearer <seu MCP_TOKEN>`

No Claude Code, por exemplo:

```sh
claude mcp add --transport http email http://127.0.0.1:8765/mcp \
  --header "Authorization: Bearer COLE_O_MCP_TOKEN"
```

O token fica guardado na configuração do assistente (e, nesse comando, no
histórico do terminal). Depois, ensine o assistente com o [`SKILL.md`](SKILL.md):
no Claude Code, copie para `~/.claude/skills/easy-smtp-imap-mcp/SKILL.md`; em outros,
cole o conteúdo nas instruções do assistente.

Para conferir, peça: "liste as pastas do meu e-mail".

## O que o assistente consegue fazer

| Ferramenta | O que faz | Limites |
|---|---|---|
| `listar_pastas` | Pastas com total e não lidos | |
| `buscar_emails` | Por remetente, assunto, texto, período e pasta | 50 por página |
| `ler_email` | Cabeçalhos, texto e lista de anexos, sem marcar como lido | 20 mil caracteres por vez |
| `baixar_anexo` | Entrega um anexo | 5 MB |
| `marcar_email` | Lido ou não lido | 50 por vez |
| `mover_email` | Move para outra pasta; devolve como desfazer | nunca lixeira nem spam |
| `arquivar_email` | Move para a pasta de arquivo | a pasta precisa existir |
| `criar_rascunho` | Salva um rascunho, sem enviar | sem anexos |
| `mover_para_lixeira` | Move para a lixeira (dá para desfazer) | exige seu ok na conversa |
| `preparar_envio` | Deixa um envio aguardando você no painel | 10 pendentes; vale 30 min; sem anexos |
| `consultar_envio` | Diz se foi enviado, descartado, expirou ou falhou | |

Não existe exclusão permanente.

## Enviar um e-mail

1. O assistente usa `preparar_envio`. Nada sai.
2. Abra o painel e confira remetente, destinatários (inclusive cópia oculta),
   assunto e texto.
3. **Enviar** ou **Descartar**. Para mudar algo, descarte e peça outro.

A cópia vai para a pasta de enviados. Se o resultado for "incerto" (a conexão
caiu no meio) ou "sem cópia", confira antes de pedir outro envio. Alguns
provedores já guardam a própria cópia; nesse caso aparecem duas.

## Onde a senha fica e como revogar

A senha é cifrada (AES-256-GCM) num banco SQLite: volume `dados` no Docker, pasta
`data/` com Node. A chave que decifra é a `MASTER_KEY`, no `.env`, fora do banco.
O painel nunca mostra a senha de volta, e ela não vai para os registros.

| Quero | Como |
|---|---|
| Tirar a senha do conector | **Apagar cadastro** no painel |
| Cortar o acesso de verdade | Troque a senha no provedor de e-mail |
| Cortar o acesso do assistente | Gere outro `MCP_TOKEN` e reinicie |
| Trocar a chave do painel | Gere outro `ADMIN_TOKEN` e reinicie |
| Trocar a `MASTER_KEY` | Gere outra, reinicie e cadastre a caixa de novo |
| Remover tudo do Docker (**apaga o cadastro e o histórico**) | `docker compose down -v` |

Reiniciar com Docker depois de mudar o `.env`: `docker compose up -d`.
Atualizar para uma versão nova: `git pull && docker compose up -d --build`.

## Publicar com HTTPS (opcional)

Só é preciso se o assistente roda fora do seu computador. Isso coloca o acesso de
leitura à sua caixa na internet, protegido pelo `MCP_TOKEN`.

1. Instale o conector no servidor (passos acima) e aponte um domínio para ele.
2. No `.env`, defina `PUBLIC_URL=https://email.seudominio.com` e reinicie.
3. Coloque um proxy reverso com HTTPS na frente **só de `/mcp`** (e, se quiser,
   `/healthz`). Há um exemplo para [Caddy](https://caddyserver.com) em
   [`docs/Caddyfile.exemplo`](docs/Caddyfile.exemplo).
4. Confira de fora:

```sh
curl -i https://email.seudominio.com/healthz                  # 200
curl -i -X POST https://email.seudominio.com/mcp              # 401 (sem token)
curl -i https://email.seudominio.com/                         # 404
```

**O painel continua fechado.** Não publique a porta 8766 nem mude o `127.0.0.1`
do `compose.yaml`. Para usá-lo num servidor, abra um túnel SSH e acesse
`http://localhost:8766` no seu computador:

```sh
ssh -L 8766:127.0.0.1:8766 usuario@servidor
```

O servidor não faz HTTPS sozinho e não tem como conferir se o proxy existe: isso
é responsabilidade de quem instala.

### Endurecer o servidor (recomendado)

- **Conta de administração com senha no `sudo`.** Quem vira `root` lê o `.env` e,
  com ele, aprova envios e recupera a senha da caixa. Um `sudo` sem senha entrega
  isso a qualquer programa que use a sua chave SSH, inclusive um assistente de IA.
- **Proxy reverso com atualização automática.** É o que fica exposto à internet.
  Se ele veio de um repositório próprio (como o do Caddy), confira se as
  atualizações automáticas do sistema o incluem; no Ubuntu, por padrão, não.
- Um usuário só para o conector, sem `sudo`, com o `.env` em modo 600.
- Firewall liberando só SSH, 80 e 443.
- Em servidor compartilhado, desligue a administração do Caddy (`admin off` no
  bloco global), para outro usuário não poder reconfigurá-lo.

## Riscos

- **O conteúdo dos e-mails vai para o seu assistente**, e portanto para a empresa
  que fornece o modelo. Pense nisso se a caixa tem dados de terceiros ou sigilosos.
- **E-mail pode conter texto feito para enganar o assistente.** As ferramentas e a
  skill avisam que é só dado, mas isso não é garantia. Cuidado ao dar ao mesmo
  assistente outros poderes (enviar mensagens, acessar a internet).
- **A aprovação de envio só protege se o assistente não tiver o `ADMIN_TOKEN`.**
  Um assistente com terminal ou acesso a arquivos neste computador pode ler o
  `.env`, entrar no painel e aprovar por você, e ainda recuperar a senha da caixa.
  Deixe o conector onde ele não alcance.
- **A lixeira tem proteção mais fraca:** quem preenche o "aprovado" é o próprio
  assistente. O que compensa é que o movimento é reversível (até o provedor
  esvaziar a lixeira).
- **Quem tiver o `MCP_TOKEN` lê e organiza sua caixa.** Trate-o como uma senha.
- Não houve auditoria de segurança independente. Sem garantia.
- Veja as limitações conhecidas no [`CHANGELOG.md`](CHANGELOG.md).

## Proteções do servidor

| Situação | O que o servidor faz |
|---|---|
| Sem `MCP_TOKEN` (rodando com Node) | Sobe só em `127.0.0.1` e recusa tudo em `/mcp` |
| Chave que não tem 64 hexadecimais, ou chaves repetidas | Não sobe |
| Escutar na rede sem token ou sem `PUBLIC_URL` https | Não sobe |
| Cabeçalho `Host`/`Origin` desconhecido | Recusa (403) |
| Teste de conexão falhou | Uma tentativa só; pausa de 30 s (senha recusada) ou 10 s |
| Sem conexão segura (TLS/STARTTLS) | Não envia a senha |

## Desenvolvimento

`npm ci --ignore-scripts && npm test` (precisa de `openssl`). Os testes usam só
servidores de e-mail falsos. Escolhas em [`docs/desenho.md`](docs/desenho.md).

## Licença

[PolyForm Noncommercial 1.0.0](LICENSE): uso pessoal e não comercial. Uso
comercial só com autorização do autor. Fornecido sem garantia, por sua conta e
risco, sem suporte garantido.
