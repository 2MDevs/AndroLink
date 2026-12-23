# Configurar o WhatsApp oficial (Meta) e o servidor (Firebase)

Ordem: **Parte 1 (Firebase)** → **Parte 2 (Meta)** → **Parte 3 (GitHub)** → **Parte 4 (webhook)**.
Nenhum token ou senha vai no chat nem no código: tudo fica em **Secrets** do GitHub.

---

## Parte 1 — Firebase

1. Abra https://console.firebase.google.com → **Adicionar projeto** → nome `percurso-app` (o Analytics é opcional).
2. No projeto: menu ⚙️ → **Uso e faturamento** → **Detalhes e configurações** → mude para o plano **Blaze** e cadastre o cartão.
   Recomendado: em Google Cloud → Faturamento → **Orçamentos e alertas**, crie um alerta de R$ 20/mês.
3. **Authentication** → Começar → em Método de login, ative **E-mail/senha**.
4. **Firestore Database** → Criar banco → local **southamerica-east1 (São Paulo)** → modo **produção**.
5. ⚙️ **Configurações do projeto** → Geral → **Seus apps** → ícone **Web (</>)** → apelido `percurso` → Registrar.
   Copie só o objeto `firebaseConfig` (de `{` até `}`). Ele **não é secreto**.
6. Chave de deploy (essa **é secreta**):
   Google Cloud Console (https://console.cloud.google.com) → selecione o projeto → **IAM e administrador → Contas de serviço** →
   **Criar conta de serviço** → nome `github-deploy` → papel **Proprietário** → Concluir →
   abra a conta → **Chaves** → Adicionar chave → **JSON**. Um arquivo .json será baixado. Não envie esse arquivo a ninguém.

## Parte 2 — Meta (WhatsApp Cloud API)

> ⚠️ O número escolhido **deixa de funcionar no aplicativo do WhatsApp** do celular.
> Antes: faça backup das conversas e, no celular, **WhatsApp → Configurações → Conta → Apagar conta** desse número.

1. https://business.facebook.com → crie (ou use) um **portfólio empresarial** para o Percurso.
2. https://developers.facebook.com/apps → **Criar app** → caso de uso **Outro** → tipo **Empresa** → vincule ao portfólio.
3. No app, adicione o produto **WhatsApp** → **Configuração da API** → **Adicionar número de telefone**:
   - Nome de exibição: **Percurso Entregas** (passa por aprovação da Meta).
   - Confirme o número pelo código SMS/ligação.
   - Anote o **Identificador do número de telefone** (Phone Number ID).
4. **WhatsApp Manager** → Configurações → **Pagamentos**: adicione o cartão.
5. Token permanente (**secreto**):
   business.facebook.com → ⚙️ Configurações do negócio → **Usuários do sistema** → Adicionar → nome `percurso-servidor`, função **Admin** →
   **Atribuir ativos**: o app (controle total) e a **conta do WhatsApp** (controle total) →
   **Gerar token** → escolha o app → validade **Nunca** → permissões `whatsapp_business_messaging` e `whatsapp_business_management` → copie o token.
6. Chave secreta do app (**secreta**): no app da Meta → **Configurações do app → Básico** → **Chave secreta do aplicativo** → Mostrar → copie.
7. Invente um **token de verificação do webhook**: qualquer sequência longa de letras e números (ex.: `percurso-` + 20 caracteres aleatórios). Guarde.
8. Modelo de mensagem: **WhatsApp Manager → Modelos de mensagem → Criar modelo**
   - Categoria: **Utilidade**
   - Nome: `percurso_localizacao`
   - Idioma: **Português (BR)**
   - Corpo:
     ```
     Olá, {{1}}! Aqui é o entregador da {{2}}. Seu pedido já saiu para entrega. Pode me enviar sua localização por aqui para eu chegar mais rápido?
     ```
   - Exemplos: `{{1}}` = `João`, `{{2}}` = `Pizzaria Exemplo`
   - Enviar para análise (costuma levar de minutos a algumas horas).

## Parte 3 — GitHub (repositório 2MDevs/AndroLink)

Settings → **Secrets and variables → Actions**.

**Secrets** (aba *Secrets* → New repository secret):

| Nome | Valor |
|---|---|
| `FIREBASE_SERVICE_ACCOUNT` | conteúdo inteiro do arquivo .json da Parte 1, passo 6 |
| `WA_TOKEN` | token permanente (Parte 2, passo 5) |
| `WA_APP_SECRET` | chave secreta do app (Parte 2, passo 6) |
| `WA_VERIFY_TOKEN` | token de verificação que você inventou (Parte 2, passo 7) |

**Variables** (aba *Variables* → New repository variable):

| Nome | Valor |
|---|---|
| `FIREBASE_PROJECT_ID` | ID do projeto Firebase (ex.: `percurso-app` ou `percurso-app-1a2b3`) |
| `WA_PHONE_ID` | Phone Number ID (Parte 2, passo 3) |
| `FIREBASE_WEB_CONFIG` | o objeto `firebaseConfig` da Parte 1, passo 5 (com as chaves `{ }`) |

Depois: aba **Actions** → **Publicar servidor (Firebase)** → **Run workflow**.
No fim, o resumo da execução mostra o **endereço do webhook**.
Rode também **Gerar APK** para o app sair já ligado ao Firebase.

## Parte 4 — Ligar o webhook na Meta

App da Meta → **WhatsApp → Configuração** → Webhook → **Editar**:
- URL de callback: o endereço mostrado no passo anterior (`https://southamerica-east1-SEU-PROJETO.cloudfunctions.net/whatsappWebhook`)
- Token de verificação: o mesmo do `WA_VERIFY_TOKEN`
- Verificar e salvar → em **Campos do webhook**, assine **messages**.

## Créditos

- Conta nova ganha **20 créditos** de teste. 1 crédito = 1 cliente avisado.
- Recarga manual (até a cobrança pela Play Store): Firebase → Firestore → `usuarios` → documento do usuário → campo `creditos`.
- Conta sem limite (a sua): crie o campo `ilimitado` = `true` (booleano).
- Limite de segurança: 150 envios por usuário por dia.

## Recarga pela InfinitePay

- Já vem configurada com a InfiniteTag `losmonteiro` (pública, sem senha). Para trocar, crie a variável `INFINITEPAY_HANDLE` no GitHub.
- Pacotes: R$ 5 = 50, R$ 10 = 100, R$ 20 = 200, R$ 50 = 500 créditos (R$ 0,10 por crédito). Ficam em `servidor/functions/whatsapp.js` (PACOTES) e em `index.html` (PACOTES).
- O servidor só credita depois de confirmar o pagamento na própria InfinitePay (`payment_check`), uma única vez por pedido.
- Vale para o APK distribuído por fora. Na versão da Play Store, a regra do Google vale para venda de créditos.
