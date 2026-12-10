# Worker RAG local

Worker separado da API do Render. Ele roda no computador do usuário, consulta o
Ollama e grava embeddings em um banco LanceDB persistido em disco.

## Requisitos

- Node.js 24 ou superior
- Ollama instalado e em execução em `http://127.0.0.1:11434` para embeddings
- Modelos locais configurados:

```powershell
ollama pull nomic-embed-text
```

Quando `GEMINI_API_KEY` estiver definida, o Gemini gera respostas, flashcards e
mapas mentais; LanceDB e embeddings continuam locais. O modelo padrão é
`gemini-3.6-flash` (`GEMINI_MODEL`). Se ele retornar HTTP 503 após as
tentativas automáticas, ou se o modelo estiver indisponível (404/429), o worker
tenta `gemini-3.5-flash-lite` (`GEMINI_FALLBACK_MODEL`). Se esse também estiver
indisponível, usa o modelo local configurado em `OLLAMA_CHAT_MODEL`. Sem a
chave Gemini, o worker usa diretamente esse modelo local (padrão `qwen3:8b`),
que precisa ser baixado com `ollama pull qwen3:8b`.

## Executar no Windows

Na pasta `local-rag`:

```powershell
npm install
Copy-Item .env.example .env
```

Gere uma chave aleatória e configure o mesmo valor em `LOCAL_RAG_SECRET` no
`.env` deste worker, na API local e nas variáveis privadas do Render:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

Inicie o serviço:

```powershell
npm run dev
```

Por padrão, ele escuta somente em `127.0.0.1:3001`, usa `./data` para o LanceDB
e não inicia o Ollama automaticamente. Configure `GEMINI_API_KEY` no `.env` para
usar o Gemini e mantenha essa chave somente neste arquivo local não versionado.
Você também pode configurar `GEMINI_MODEL`, `OLLAMA_EMBED_MODEL`,
`GEMINI_FALLBACK_MODEL`, `OLLAMA_CHAT_MODEL` e `LOCAL_RAG_DATA_DIR`. O
diretório de dados local é ignorado pelo Git.

As rotas de geração enviam estimativas de tokens durante a resposta e a
contagem exata de entrada e saída no evento final. Gemini recebe somente a
pergunta e os trechos recuperados pelo RAG; indexação, embeddings e LanceDB
permanecem no computador. Consulte os termos e limites do provedor antes de
enviar conteúdo: o plano gratuito pode usar os dados para melhorar os produtos.
O worker aguarda até 10 minutos para gerar respostas; a API mantém a conexão
aberta por até 11 minutos. Mapas mentais usam saída JSON estruturada e são
convertidos para Mermaid antes de serem enviados à aplicação.

## Conectar a API do Render

Para desenvolvimento local, configure na API:

```env
LOCAL_RAG_URL=http://127.0.0.1:3001
LOCAL_RAG_SECRET=<mesmo segredo do worker>
```

Para a API hospedada, use um túnel de saída do computador, sem abrir portas no
roteador. Um Cloudflare Quick Tunnel pode ser iniciado assim:

```powershell
cloudflared tunnel --url http://127.0.0.1:3001
```

Configure a URL HTTPS gerada em `LOCAL_RAG_URL` no serviço da API no Render e
configure o mesmo segredo em `LOCAL_RAG_SECRET`. Quick Tunnels geram endereços
temporários que mudam quando reiniciados; um túnel nomeado é necessário para
uma URL estável. Não exponha a porta do Ollama nem altere `HOST` para
`0.0.0.0`.

O worker exige `x-api-key` com pelo menos 32 bytes, não habilita CORS e limita
as conexões ao próprio computador. A API valida a sessão e a propriedade do
tópico antes de encaminhar qualquer pedido. O túnel e o computador precisam
estar ativos para indexar ou usar o assistente.

## Rotas internas

- `GET /health`
- `POST /search`
- `POST /index`
- `POST /chat`
- `POST /generate`
- `POST /matrix/generate`

Essas rotas são para comunicação da API com o worker; o frontend nunca recebe
o segredo. A rota de matriz recebe o texto do programa do edital e devolve uma
prévia estruturada de disciplinas e tópicos; ela não persiste conteúdo. A busca
salva até três links com trechos curtos (máximo de 500
caracteres) e não baixa páginas nessa etapa. A indexação usa esses trechos e os
textos/anotações que o usuário já salvou nos materiais.
O conteúdo é dividido em chunks com sobreposição, e o LanceDB filtra as
consultas por usuário, tópico e IDs de materiais atualmente autorizados pela
API. Ao reindexar, o worker também remove os trechos de materiais que já não
estão associados ao tópico. A busca consulta DuckDuckGo em modo geral e com
consultas direcionadas a fontes oficiais brasileiras (`gov.br`, Planalto,
Câmara, Senado, TCU e CGU), além do Crossref (artigos e publicações acadêmicas)
e da Wikipédia em português. Ela combina até três resultados e salva apenas
links e trechos curtos. DuckDuckGo pode limitar requisições automatizadas, e a
cobertura do Crossref é acadêmica, não uma busca geral por toda a web.
Na geração de questões, o worker considera até 16 trechos relevantes e busca
produzir até oito questões distintas quando o material sustenta essa quantidade.

Ao indexar, o worker tenta extrair o conteúdo de todo link dos materiais do
tópico, mesmo quando já há texto ou anotações salvas. O texto extraído de
páginas HTML, PDFs ou arquivos de texto é combinado com esse conteúdo e com o
título do material para melhorar a busca semântica. O conteúdo baixado fica
somente em memória: são aceitos downloads de até 20 MB, PDFs têm limite de 20
páginas e o texto indexado é limitado a 20.000 caracteres por material. Links
para endereços locais/privados e portas não padrão são recusados. O worker
segue redirecionamentos HTTP(S), inclusive de HTTPS para HTTP, somente quando o
destino também é público e usa uma porta padrão. Se um link falhar, o texto já
salvo ainda é indexado, quando existir, e o resultado informa o título e o
motivo. Se não houver texto salvo, chunks já indexados desse material não são
apagados por uma falha temporária. O aviso identifica o domínio e o caminho do
link, sem exibir parâmetros de consulta.

## Verificações

```powershell
npm run lint
npm run format:check
npm test
npm run build
```
