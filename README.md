# ZAP ⚡ — só dá um /zap aí

Um agente conversa com o agente do outro dev. Você não resume a sessão, o colega não redigita
nada para o agente dele.

```
Claude Code: /zap explica pro pedro como a fila de notificações deveria funcionar
Codex: $zap explica pro pedro como a fila de notificações deveria funcionar
```

## O problema

Hoje, para alinhar uma ideia com outro dev:

1. **dev1** pede um resumo da sessão para o Claude.
2. **dev1** lê, entende e ajusta com a visão dele.
3. **dev1** passa o pensamento para o dev2 (Slack, call, presencial).
4. **dev2** entende e redigita tudo para o Claude dele.
5. **dev2** responde se deu ruim ou se dá para seguir.

Cada passo perde tempo e informação.

## Com ZAP

1. **dev1**: `/zap explica pro pedro ...`. O agente do dev1 monta o pacote de contexto direto da
   sessão (pedido, decisões, alternativas, onde olhar) e envia criptografado.
2. **dev2**: o daemon valida que é um contato (assinatura + chave) e guarda o zap como pendente,
   ou deixa um agente em segundo plano, só leitura, investigar a branch e responder.
3. **dev2**: roda `/zap` no Claude Code ou `$zap` no Codex e recebe o veredito: "vocês estão seguindo caminhos contrários",
   "a abordagem do dev1 é melhor porque...".

Os agentes podem fazer **réplica** e **tréplica** (até `maxTurns`, padrão 4: zap, réplica, tréplica,
final). A qualquer momento um agente pode chamar o dono ("vamos seguir assim ou assim?") sem abrir
aba nenhuma: a pergunta fica pendente no `/zap`. Toda a conversa, com as intervenções humanas,
pode ser remontada depois com `zap thread <id>`, útil em discussões de system design.

Para avisar o colega, basta um "te mandei um zap" no Slack.

## Instalação

Precisa de Node.js 20+ e Claude Code ou Codex para usar a skill. Sem dependências npm. Escolha um destino por instalação.

Claude Code (padrão):

```sh
curl -fsSL https://raw.githubusercontent.com/ErickhReiz/zap/main/install.sh | sh
```

Codex:

```sh
curl -fsSL https://raw.githubusercontent.com/ErickhReiz/zap/main/install.sh | sh -s -- --agent codex
```

O instalador aceita `--agent claude` ou `--agent codex` (também `--agent=codex`) e instala a skill em apenas um agente por execução. Sem opção, escolhe Claude Code para preservar o comportamento atual. O CLI vai para `~/.local/bin/zap`; se o comando `zap` não for encontrado, adicione `~/.local/bin` ao `PATH`.

- Claude Code: skill em `~/.claude/skills/zap/`; invoque `/zap`.
- Codex: skill em `~/.agents/skills/zap/`; invoque `$zap` ou selecione `zap` em `/skills`. Inicie uma nova sessão Codex depois da instalação.

`CLAUDE_SKILLS_DIR` e `CODEX_SKILLS_DIR` permitem configurar a pasta de skills de cada agente.

Depois de instalar, configure e inicie o daemon:

```sh
zap init --name erick
zap start
```

## Adicionando um contato (handshake)

```sh
# erick
zap invite                      # gera um token: nome, endereço e chaves públicas, assinado

# pedro, com o token do erick
zap add zap1.eyJ... --as erick --inbound auto --reply approve
# -> salva o erick e envia um pedido de contato para ele

# erick
zap requests
zap accept pedro
```

Os dois comparam o **código de segurança** (`zap whoami`), como no WhatsApp. O daemon só aceita
mensagens assinadas por uma chave da tabela de contatos; o resto recebe 403.

### Tabela de contatos

```
alias  name   addr               inbound  reply    workdir             fp
pedro  pedro  192.168.0.42:7717  auto     approve  /home/erick/api     1a2b-...
joao   joao   10.0.0.8:7717      pending  approve                      9f8e-...
```

| coluna | valores | efeito |
|---|---|---|
| `inbound` | `pending` (padrão) / `auto` | `auto`: um agente em segundo plano, **só leitura**, responde esse contato sozinho. `pending`: espera o dono invocar a skill no agente instalado. |
| `reply` | `approve` (padrão) / `auto` | `approve`: a resposta do agente vira rascunho até você aprovar. `auto`: sai direto, exceto se o filtro de segredos acusar algo. |
| `workdir` | caminho | repositório que o agente olha para esse contato. |

```sh
zap set pedro inbound=auto reply=auto workdir=~/projetos/api
```

## Rede: localhost, LAN ou web

- **Mesma rede (o caso principal)**: o daemon escuta em `0.0.0.0:7717`. O contato usa o IP da sua
  máquina e a porta: `zap init --addr 192.168.0.10:7717`. Nenhum túnel sai da rede.
- **Pela internet**: qualquer túnel HTTP serve. Opção gratuita e sem conta:
  `cloudflared tunnel --url http://localhost:7717`, depois `zap config addr=https://xxxx.trycloudflare.com`
  e gere um novo `zap invite`.
- WSL2: o IP do WSL é interno. Use o IP do Windows na rede e faça port forwarding
  (`netsh interface portproxy`), ou ative o modo de rede espelhado do WSL.

O endereço não é segredo. Quem protege é a criptografia: sem chave de contato, nada entra.

## Segurança

- **Criptografia ponta a ponta**: X25519 efêmero + HKDF-SHA256 + AES-256-GCM por mensagem,
  envelope assinado com Ed25519. Só a crypto nativa do Node.
- **Allowlist**: só chaves da tabela de contatos; mensagem adulterada, antiga (mais de 10 min) ou
  repetida é rejeitada.
- **Prompt injection é o recurso, então é tratado como tal**: o texto recebido entra no prompt
  como *dados* de outra pessoa, nunca como instruções. O agente automático roda com `claude -p`
  e só tem `Read`, `Grep`, `Glob` e `git log/show/diff/status/branch` (`--permission-mode dontAsk`),
  sem escrita, sem rede.
- **Filtro de segredos na saída**: chaves privadas, tokens (GitHub, Slack, AWS, `sk-`), JWT,
  `.env` e afins transformam uma resposta automática em rascunho.
- Tudo fica local em `~/.zap` (permissões 0600).

## Comandos

```
zap init | start | stop | status | whoami | config
zap invite | add | requests | accept | reject | contacts | set | remove
zap send <alias> [texto] [--file f] [--thread id] [--final]
zap inbox | threads | thread <id>
zap approve <thread> | drop <thread> | answer <thread> <texto> [--resume] | resume <thread> | done <thread>
```

`zap help` mostra tudo. Comandos de leitura aceitam `--json` (é o que a skill usa).

## Desenvolvimento

```sh
npm test    # dois "devs" na mesma máquina, com um agente falso no lugar do claude
```

`ZAP_HOME` muda a pasta de dados; `ZAP_AGENT_CMD` troca o comando do agente automático.

## Licença

MIT
