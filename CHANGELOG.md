# Changelog

## 0.1.0 — 2026-12-31

Primeira versão pública.

- Servidor MCP em `/mcp`, com token obrigatório e escuta só no próprio computador
  por padrão.
- Painel do dono para cadastrar, testar e apagar a caixa; senha cifrada.
- Ler: pastas, busca, e-mail e anexos.
- Organizar: marcar, mover, arquivar, rascunho e lixeira (com aprovação).
- Enviar somente com aprovação do dono no painel.
- Auditoria sem conteúdo de e-mail nem credencial.
- Skill para o assistente (`SKILL.md`).

### Limitações conhecidas

- Sem anexos no envio, exclusão permanente, criação de pastas ou filtros.
- Uma caixa por instalação.
- Validado numa caixa real do UOL: cadastro, listagem de pastas e envio aprovado
  no painel, com uma única cópia em Itens Enviados. Os testes automáticos usam
  servidores de e-mail falsos; outros provedores não foram testados.
