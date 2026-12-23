# MTAT in Docker (beta)

Esecuzione *turn-key* del motore MTAT v3.1 in un container Linux (PowerShell 7 + VMware PowerCLI),
senza installare nulla sul proprio PC a parte Docker.

## Avvio rapido

```bash
docker compose up -d --build
# poi aprire http://localhost:8600
```

Il primo build scarica PowerCLI da PowerShell Gallery (serve accesso a `www.powershellgallery.com`).

| Comando | Effetto |
|---|---|
| `docker compose logs -f` | log del motore (stesso contenuto di `MTAT_debug_log.txt`) |
| `docker compose restart` | riavvio pulito (chiude le sessioni vCenter aperte) |
| `docker compose down` | stop; i log restano nel volume `mtat-data` |

Il pulsante **Exit Engine** dell'interfaccia termina il processo: con `restart: unless-stopped`
Docker lo riavvia subito, quindi in pratica equivale a "reset delle sessioni".

## Differenze rispetto all'esecuzione desktop

Lo script resta lo stesso (`MTAT_v3_1.ps1`); il comportamento container è attivato solo da
variabili d'ambiente, già impostate nell'immagine:

| Variabile | Default container | Default desktop | Significato |
|---|---|---|---|
| `MTAT_HEADLESS` | `1` | non impostata | niente apertura browser, niente auto-spegnimento per assenza di heartbeat UI, log su stdout |
| `MTAT_PORT` | `8600` | auto (8600+) | porta fissa |
| `MTAT_BIND_HOST` | `+` (tutte le interfacce) | `127.0.0.1` | interfaccia di ascolto dentro il container |
| `MTAT_ALLOWED_HOSTS` | vuota | vuota | hostname aggiuntivi accettati nell'header `Host` (oltre a localhost/127.0.0.1/[::1]); un'eventuale `:porta` viene ignorata |
| `MTAT_DATA_DIR` | `/var/lib/mtat` (volume) | temp di sistema | dove viene scritto `MTAT_debug_log.txt` |

## Sicurezza

Di default MTAT **non ha autenticazione**: chi raggiunge la porta può usare le sessioni vCenter
aperte. Per un servizio condiviso c'è il profilo con accesso e HTTPS descritto sotto (#58).
Per questo il compose pubblica la porta solo su `127.0.0.1` dell'host. Per l'accesso da altre
macchine:

```bash
MTAT_PUBLISH_ADDR=0.0.0.0 MTAT_ALLOWED_HOSTS=mtat.lab.local docker compose up -d
```

solo su rete fidata, oppure con `docker-compose.secure.yml`.

Protezioni nel motore (sempre attive, anche in modalità desktop):
- **Host allowlist**: richieste con header `Host` diverso da localhost/127.0.0.1/[::1] o da
  `MTAT_ALLOWED_HOSTS` → 403. Blocca il DNS rebinding, che l'ascolto su tutte le interfacce
  (`MTAT_BIND_HOST=+`) altrimenti renderebbe possibile.
- **Anti-CSRF**: POST con header `Origin` diverso (host **e porta**) da quello della richiesta → 403,
  anche se arriva da un'altra app su localhost. La UI di MTAT (same-origin) e i client
  non-browser (senza `Origin`) passano.

Come nella versione desktop, i certificati self-signed di vCenter vengono accettati (`-InvalidCertificateAction Ignore`).

## Servizio condiviso: accesso, HTTPS e analisi salvate (#58)

```bash
MTAT_PUBLIC_HOST=mtat.example.com docker compose -f docker-compose.yml -f docker-compose.secure.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.secure.yml exec mtat pwsh -NoProfile -File /opt/mtat/new-ui-user.ps1 -User alice
# poi aprire https://mtat.example.com:8443
```

Il profilo pubblica **solo il proxy** Caddy (`docker/caddy/Caddyfile`). Il motore non è più
raggiungibile dall'host: il proxy lo contatta sulla rete del compose. In questo modo la porta
pubblica può stare su `0.0.0.0`.

| Variabile | Default | Effetto |
|---|---|---|
| `MTAT_AUTH` | non impostata | `1`: UI e API richiedono l'accesso. Senza sessione: pagine → `/login`, API → 401. Resta aperto solo `GET /api/ping` (healthcheck) |
| `MTAT_AUTH_USERS_FILE` | `<MTAT_DATA_DIR>/ui-users.txt` | utenti, una riga `<utente> pbkdf2-sha256$<iterazioni>$<salt>$<hash>`; riletto quando cambia |
| `MTAT_SESSION_HOURS` | `8` | durata dell'accesso. Le sessioni stanno in memoria: un riavvio richiede di accedere di nuovo |
| `MTAT_COOKIE_SECURE` | non impostata | `1`: cookie `Secure` (impostata dal profilo, perché la UI è servita in HTTPS) |
| `MTAT_TRUST_PROXY` | non impostata | `1`: indirizzo del client da `X-Forwarded-For`, per il blocco dopo 5 tentativi falliti (solo dietro il proxy) |
| `MTAT_SAVE_RESULTS` | non impostata (`1` nel profilo) | ogni analisi completata salvata nel volume come pacchetto `mtat-package/1`, cliente `saved` |
| `MTAT_ASYNC_ANALYZE` | non impostata (`1` nel profilo) | `/api/analyze` gira su un worker in background: ping, heartbeat e gli altri utenti restano serviti (#6) |
| `MTAT_ANALYZE_WORKERS` | `2` | analisi contemporanee al massimo; le altre aspettano in coda |
| `MTAT_PUBLIC_HOST` | obbligatoria | nome con cui i client raggiungono il server; diventa anche `MTAT_ALLOWED_HOSTS` |
| `MTAT_HTTPS_PORT`, `MTAT_HTTPS_PUBLISH_ADDR` | `8443`, `0.0.0.0` | porta e indirizzo pubblicati dal proxy |

- **Utenti**: `new-ui-user.ps1` chiede la password due volte e non la accetta come argomento, quindi
  non finisce nella shell history. Per gli script c'è `-PasswordFromStdin`. La password deve avere
  almeno 12 caratteri. Con `-Remove` l'utente viene tolto, e le sue sessioni aperte terminano alla
  richiesta successiva.
- **Cookie**: `HttpOnly`, `SameSite=Strict`, `Secure`. Il guard Host/Origin resta attivo: Caddy
  inoltra l'header `Host` originale, quindi un POST cross-site con un cookie valido riceve
  comunque 403.
- **Certificato**: `tls internal` usa la CA locale di Caddy. Il certificato radice da distribuire ai
  browser è nel volume `caddy-data` (`/data/caddy/pki/authorities/local/root.crt`). Per usare un
  certificato proprio, montarlo nel container `proxy` e sostituire la riga con
  `tls /certs/mtat.crt /certs/mtat.key`.
- **Analisi salvate**: compaiono nella tab **5. Data Transfer**, cliente `saved`, e si aprono
  con **Load**. Contengono nomi reali: il volume `mtat-data` ha la stessa sensibilità
  dell'inventario vCenter.
- **Con il ricevitore** (#61): `-f docker-compose.yml -f docker-compose.receiver.yml -f docker-compose.secure.yml`
  (il file `secure` va per **ultimo**, così azzera le porte pubblicate dal motore). I client inviano
  a `https://<host>:8611` e non serve più `MTAT_UPLOAD_ALLOW_HTTP`.
- **Analisi in background** (#6): il codice dell'analisi non cambia, cambia solo il thread. Ogni worker
  entra nella sessione vCenter del motore con il suo session secret (`Connect-VIServer -Session`),
  quindi non vengono conservate né passate credenziali. Una disconnessione dal passo 1 chiude la
  sessione anche per i worker. La variabile si può usare anche senza il profilo, per esempio
  `MTAT_ASYNC_ANALYZE=1 docker compose up -d`.

## Trasferimento dati: client di raccolta e server (#61)

Due modalità opzionali, spente di default (senza variabili il comportamento resta quello originale).

**Server ricevitore** (`docker-compose.receiver.yml`):

| Variabile | Default | Note |
|---|---|---|
| `MTAT_RECEIVER_PORT` | vuota | seconda porta che serve **solo** `POST /api/upload` e `GET /api/ping`; tutto il resto → 404 |
| `MTAT_UPLOAD_TOKENS_FILE` | `$MTAT_DATA_DIR/upload-tokens.txt` | una riga per token: `<alias-cliente> <sha256-del-token> [AAAA-MM-GG]` |
| `MTAT_UPLOAD_MAX_MB` | `20` | dimensione massima di un pacchetto (413 oltre) |
| `MTAT_RECEIVER_PUBLISH_ADDR` | `127.0.0.1` | indirizzo dell'host su cui pubblicare la porta 8610 |

- **Token**: `docker compose exec mtat pwsh -NoProfile -File /opt/mtat/new-upload-token.ps1 -Customer cliente-01 -Days 30`
  stampa il token **una sola volta**; nel file resta solo l'hash. **Revoca**: cancellare la riga.
  Il file viene riletto a ogni upload, quindi non serve riavviare. Token mancante o sconosciuto → 401,
  scaduto → 403. Usare alias, mai il nome reale del cliente.
- Il cliente a cui va il pacchetto è quello del token, non un campo del pacchetto: un token non può
  scrivere nell'inbox di un altro cliente.
- I pacchetti finiscono in `$MTAT_DATA_DIR/inbox/<alias>/` (JSON più un file `.meta.json`). La tab
  **5. Data Transfer** della UI li elenca e li apre; lì si può anche caricare un pacchetto portato offline.
- Sulla porta del ricevitore non vale l'allowlist degli `Host`, perché ogni richiesta richiede un
  token. Le richieste con header `Origin`, cioè da browser, vengono rifiutate (403).
- **TLS**: il motore parla solo http. Per l'esposizione verso i clienti serve un reverse proxy che
  termini TLS davanti alla 8610, con `MTAT_RECEIVER_PUBLISH_ADDR=0.0.0.0` o con il proxy sulla stessa
  rete compose. La porta della UI (8600) resta su loopback.

**Dal portale: codici di abbinamento e RVTools (#65)**. Disponibili solo in modalità ricevitore.

| Variabile | Default | Note |
|---|---|---|
| `MTAT_PAIRING_HOURS` | `2` (max 24) | validità di un codice di abbinamento |
| `MTAT_PUBLIC_RECEIVER_URL` | `http://<host del portale>:<porta ricevitore>` | URL del ricevitore nel comando mostrato; il profilo `secure` lo imposta a `https://<MTAT_PUBLIC_HOST>:8611` |
| `MTAT_COLLECTOR_IMAGE` | `mtat:3.1-beta` | immagine nel comando mostrato (`secure`: `ghcr.io/danielesalpietro/mtat:3.1-beta`; se il pacchetto GHCR non è pubblico serve `docker login` o una build locale) |

- `POST /api/pairing {customer}` (porta della UI, con l'accesso di #58 se attivo) crea un codice
  `mtatpair-…` monouso a scadenza. Il codice è mostrato **una sola volta**; in
  `$MTAT_DATA_DIR/pairing-codes.json` resta solo l'hash, con cliente, utente e stato.
- Il collettore lo usa come un token di upload. Al primo pacchetto accettato il codice è consumato:
  un secondo upload, o uno dopo la scadenza, riceve 403. Il pacchetto finisce nell'inbox del
  cliente del codice, con `via` = `pairing`.
- `GET /api/pairing` elenca i codici con lo stato (in attesa / ricevuto / scaduto), mai il codice
  né l'hash. La UI lo interroga ogni 10 s finché c'è un codice in attesa, e **Open** apre il pacchetto.
- Il link `http://localhost:8600/#pair=<codice>` porta il codice nel frammento dell'URL, che il
  browser non invia a nessun server. Il collettore lo inserisce nel campo token e lo toglie dalla
  barra degli indirizzi.
- **RVTools dal portale**: vHost (e vMemory/vInfo) letti nel browser con lo stesso parser della
  Baseline, poi salvati con `POST /api/inbox/import`. Le colonne grezze (IP, annotazioni…) non
  lasciano il browser.

**Client di raccolta** (`docker-compose.client.yml`, oppure `MTAT_CLIENT=1` sul desktop):

| Variabile | Default | Note |
|---|---|---|
| `MTAT_CLIENT` | vuota | `1` mostra la tab **5. Data Transfer** e abilita `POST /api/package/send` |
| `MTAT_UPLOAD_URL` | vuota | URL del server proposto nella tab (es. `https://mtat.example.com:8610`) |
| `MTAT_UPLOAD_ALLOW_HTTP` | vuota | `1` ammette `http://` verso host diversi da localhost (solo test, es. il gemello) |

- Il pacchetto si costruisce nel browser a partire dai dati della sessione: analisi live, import
  MTAT o History, export RVTools aggiunti nella tab. Con la pseudonimizzazione attiva i nomi
  vengono sostituiti prima dell'invio, e la mappa dei nomi si salva solo in locale.
- L'invio passa dal motore locale, server-to-server, senza seguire redirect. Il token non viene
  salvato né scritto nei log.
- Le credenziali vCenter non entrano mai nel pacchetto.

Prova completa sul gemello: `docker-compose.transfer-twin.yml` (comandi nel README principale),
test automatico `tests/transfer-e2e.js` (CI `twin-e2e`).

## Rete

Il container deve raggiungere vCenter sulla 443/TCP. `Get-EsxCli` (stato tiering per host) passa
anch'esso da vCenter, non serve accesso diretto agli ESXi.

## CA aziendali / proxy con ispezione TLS

Copiare i certificati root (`*.crt`, formato PEM) in `docker/certs/` e ricostruire l'immagine.

## Parametri di build

| Build arg | Default | Note |
|---|---|---|
| `PWSH_IMAGE` | `mcr.microsoft.com/powershell:7.4-ubuntu-22.04` | PowerShell 7.4 LTS |
| `POWERCLI_VERSION` | `13.3.0.24145081` | release PowerCLI di riferimento: si installa solo `VMware.VimAutomation.Core` con le sue dipendenze, alle versioni esatte fissate dal manifest di `VMware.PowerCLI` (`docker/install-powercli.ps1`); la build fallisce se l'insieme installato non è coerente (`docker/verify-powercli.ps1`) |
| `SKIP_POWERCLI` | `0` | `1` solo per smoke test offline: senza PowerCLI il motore si chiude all'avvio |

## CI

`.github/workflows/docker-image.yml` costruisce l'immagine con PowerCLI reale, esegue uno smoke
test e, su `main` o tag `v*`, la pubblica su `ghcr.io/<owner>/mtat`.
