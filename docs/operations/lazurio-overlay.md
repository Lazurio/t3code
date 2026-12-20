# Lazurio T3 Code: overlay

Specifikace chování, které overlay Lazuria přidává do T3 Code a které je příliš
podrobné pro [runbook vydávání](./lazurio-fork-release.md). Runbook drží, jaké
commity overlay má, jak se hlídá, testuje a vydává; tady je popsané, co overlay
dělá a kde jsou jeho švy v upstream souborech.

## Prohlížeč Environmentu

**Rozhodnutí 0191 (plán DEV-6646, Lazurio/t3code#40); záložky vlákna a Nová karta podle
LazurioPlatform F47, krok 4 (úkol 501).** Na Remote
Environmentu běží jeden sdílený Chromium. Agenti každého vlákna v něm pracují ve
vlastním okně přes CLI `agent-browser` a člověk s nimi pracuje v pohledu za
bránou Environmentu, kde `https://browser.<vm>.<org>.lazurio.io/t/<id>` ukazuje
právě jednu vzdálenou záložku (rozhodnutí F39 LazurioPlatform). Upstream od
v0.1.0 dává webovému klientovi vlastní serverový prohlížeč (#15328), headless
chrome-headless-shell s izolovanými kontexty. Na Environmentu Lazuria je ale
jediným prohlížečem webového T3 prohlížeč Environmentu (rozhodnutí Admina
k přestavbě na v0.1.0, Lazurio/t3code#70), a tak overlay dělá tohle:

- **Server: sezení vlákna.** Procesy agentů, které T3 spouští pro jedno vlákno, a
  terminály vlákna dostanou `AGENT_BROWSER_SESSION=t3-<id vlákna>`. Jméno smí mít
  jen `[A-Za-z0-9_-]` a nejvýš 64 znaků (gramatika agent-browser a limit jeho
  dashboardu). Běžné id vlákna (UUID) se do jména vejde beze změny. Id s jinými
  znaky nebo delší (například importované vlákno `import:<instance>:<sezení>`)
  dostane místo nich `-`, zkrátí se a na konec dostane hash celého id, takže dvě
  vlákna nikdy nesdílejí sezení ani okno. Jméno nesou tři švy. Každý proces agenta
  jednoho vlákna startuje přes `AgentScope` serveru (upstream #17662); overlay
  ho obalí dekorátorem (`decorateAgentScope`, jeden řádek v `server.ts`), který
  takovému spuštění předřadí `/usr/bin/env AGENT_BROWSER_SESSION=<jméno>`
  a ostatní pole spuštění nechá, jak jsou (`{ ...launch, … }`), takže projde
  i pole, které upstream přidá později (Lazurio/t3code#86). Tak sezení dostanou
  Claude Code jako nativní binárka, Pi, Muse a agenti ACP. Proces, který
  upstream označí jako sdílený (`shared`, od v0.1.1 app-server Codexu, #18329),
  dekorátor podle tohoto příznaku přeskočí, stejně jako příkaz, který nejde
  najít. Codex spouští jeden app-server pro všechna vlákna instance, takže jeho
  proces žádné vlákno nejmenuje. Jméno proto nese konfigurace každého vlákna Codexu
  (`shell_environment_policy.set.AGENT_BROWSER_SESSION` v `thread/start`,
  `thread/resume` a `thread/fork`, jeden řádek v `CodexAdapterV2.ts`) a Codex
  ho nastaví příkazům, které agent vlákna spouští; samotný app-server a jeho MCP
  servery ho nemají. Terminál vlákna startuje přes `AgentScope` bez vlákna, jen
  se jménem `terminal`, protože upstream podle vlákna vede evidenci procesů jeho
  agentů (`oomKilled`, `clear`). Jméno proto dostane v prostředí, se kterým
  správce terminálů spouští shell vlákna (`setTerminalSession`, jeden řádek
  v `terminal/Manager.ts`, Lazurio/t3code#73), a stránka, kterou v terminálu
  otevře `BROWSER` nebo `xdg-open` (na Remote Environmentu `lazurio browser open`),
  přibude do záložek vlákna jako stránka jeho agenta. Terminál, který už běží,
  ho dostane až po svém restartu. Sezení nedostanou servery OpenCode, Cursor
  (běží v procesu serveru), Grok na Linuxu (vlastní cgroup lease), Claude Code
  spuštěný jako skript a Windows. Proměnná jen pojmenovává sezení, nic
  nepovoluje a platí i při vypnutém přístupu agentů k prohlížeči T3.
- **Server: serverový prohlížeč upstreamu.** S `T3CODE_LAZURIO_FOLDER` ho
  server nestaví: místo upstream `ServerBrowser` dostane vypnutou službu bez
  záložek (`lazurio/serverBrowser.ts`, brána v `server.ts`). Prohlížeč upstreamu
  se tak u brokera náhledu neregistruje, neběží jeho úklid nečinných záložek ani
  kanál desktopu a chrome-headless-shell se pro prohlížení nestáhne ani
  nespustí. Deskriptor
  Environmentu pak `capabilities.serverBrowser` neuvádí (`ServerEnvironment.ts`),
  a proto web, desktop ani mobil serverové záložky nenabízejí. Brána, deskriptor
  i hostitel níž se ptají jednoho predikátu (`lazurio/lazurioEnvironment.ts`),
  takže oba hostitelé nikdy neběží současně. Vykreslení HTML (`html_preview`)
  zůstává upstreamu: nenačítá weby a lidem nic neukazuje. Tím odpadá
  Lazurio/t3code#43: nástroje prohlížeče T3 nepracují v headless prohlížeči bez
  přihlášení, ale v prohlížeči Environmentu.
- **Server: nástroje prohlížeče T3.** Nástroje `preview_open`,
  `preview_snapshot`, `preview_act` (od v0.1.3 jeden akční nástroj místo osmi,
  #25423) a další ovládají prohlížeč Environmentu,
  takže agent ve webovém T3 pracuje ve stejném okně jako `agent-browser` a člověk
  v pohledu. Hostitel uvnitř serveru T3 se u brokera náhledu registruje pod
  klientským id serverového prohlížeče upstreamu
  (`SERVER_BROWSER_AUTOMATION_CLIENT_ID`), jako preferovaný a se všemi
  serverovými operacemi. Desktop se od v0.1.0 k brokeru nepřipojuje, takže je
  hostitel na Environmentu Lazuria jediný, a s tímto id dostane agent
  vysvětlení selhání od hostitele jako upstream `reason`. Registruje se jen na
  Environmentu Lazuria (`T3CODE_LAZURIO_FOLDER`), který prohlížeč deklaruje:
  `~/.local/bin/lazurio browser link --json` skončí 0 s `{"kind":"browser-link"}`.
  Jinak (exit 10, chybějící binárka, cokoli jiného) se neregistruje a ptá se
  znovu každou minutu; bez `T3CODE_LAZURIO_FOLDER` se neptá vůbec. Záložka je
  id cíle DevTools prohlížeče. `preview_open` bez
  záložky znovu použije aktuální záložku, dokud je otevřená (kontrakt nástroje);
  vlákno bez ní dostane vlastní okno z
  `lazurio browser window --session t3-<id vlákna>`, tedy okno, ke kterému je
  navázané sezení agent-browser, a restartovaný server ho najde znovu;
  `reuseExistingTab: false` otevře další okno ve výchozím kontextu a `tabId`
  z odkazu pohledu `…/t/<id>` nebo od jiného agenta záložku předá. V jedné
  záložce běží jedna operace po druhé a člověk v ní smí pracovat současně. Na
  `open` odpoví hostitel nejpozději do 60 s, i když broker upstreamu dává 660 s,
  takže zaseknuté `lazurio browser window` nedrží požadavek 11 minut.
  Od v0.1.7 bere `preview_open` i cíl dev serveru `target` (#28027): cíl
  s portem hostitel otevře na `localhost` svého Environmentu
  (`resolveNavigationUrl`) a odpověď na open s cílem drží `view` otevření i po
  navigaci (`toolkits/preview/handlers.ts`).
  `preview_resize`, `preview_set_appearance` a odpověď na dialog stránky by
  změnily, co člověk vidí, a nahrávat host neumí: odpoví chybou, která řekne,
  co místo toho. `upload` umí jen s lokátorem pole souboru (výběr souboru, který
  stránka otevře sama, zůstává člověku) a `close` záložku pro vlákno pustí jako
  × člověka a nechá ji otevřenou. Záložky vlákna upstream `PreviewManager` nezná,
  proto `t3_preview_list` a `tabs` v `preview_status` čtou záložky vlákna
  (s adresou, titulkem a `view`) a `t3_preview_close` pošle `close` hostiteli jen
  pro záložku, kterou vlákno drží; jinou odmítne chybou (Lazurio/t3code#200). Každou záložku, kterou
  `preview_open` otevře nebo převezme, zapíše host do záložek vlákna (viz níže),
  se žádostí ji ukázat, pokud nežádá práci na pozadí (`open: false`, nebo
  zastaralé `show: false`; `open` má přednost jako v desktopové aplikaci).
  `preview_open` pak odpoví `visible: true` a další `preview_status`,
  `preview_open` a `preview_navigate` vlákna odpovídají `visible: true`, dokud je
  jeho aktuální záložka otevřená; rozhoduje poslední `preview_open`. Webové T3
  na takovou žádost otevře pravý panel samo. Obrazovku člověka host nevidí:
  zavřený panel i klient bez panelu se počítají jako ukázané. Proto `preview_open`
  u každé záložky, kterou otevře nebo převezme, vrátí i `view`, adresu jejího
  pohledu `<origin pohledu>/t/<id>` na originu z `link` deklarace, stejnou, jakou
  rámuje pravý panel (Lazurio/t3code#88). Popis nástroje agentovi říká, že ji
  otevře člověk bez inline náhledu, tedy v desktopové nebo mobilní aplikaci; ve
  webovém T3 se odkaz na ni otevře v pravém panelu. Deklarace bez `link` dává
  odpověď bez `view`. Stránky ovládá
  upstream engine `preview/ServerBrowserPage.ts` beze změny (snímek s refy,
  klik, psaní, hover, výběr, tažení, soubory, klávesy, scroll, evaluate
  a čekání) nad Playwrightem připojeným přes CDP; overlay má jen navigaci
  a diagnostiku stránky (`environmentBrowserPage.ts`). Stránka připojená přes
  CDP nemá viewport Playwrightu, proto host žádá snímek v měřítku obrazovky
  (`renderScale: "display"`, upstream #19913): engine pak změří okno sám, jako
  u záložek, které upstreamu kreslí desktop, a snímek širokého okna zmenší
  nejvýš na 1280 px. Snímek vyžádaný s `fullScreenshot` (rozhodnutí A2
  v Lazurio/t3code#185) dostane navíc i snímek v plném rozlišení
  (`ServerBrowserPage.ts`, `previewAutomation.ts`). Engine ve snímku maskuje hodnoty hesel (#20446) a ve
  stromu přístupnosti vynechá obsah adres `data:` (#22156); diagnostika
  overlaye ho vynechá v síťových záznamech a ve vlastních zprávách konzole
  Chromia stejnými funkcemi enginu (`withoutDataPayload`, `consoleText`) jako
  host upstreamu. Prohlížeč přitom zůstává prohlížečem Environmentu: Playwright
  nemění výchozí kontext (`noDefaults`), host ani engine nepřidávají kontext,
  skript, binding ani user agent, které by stránka viděla (engine si pro snímek
  zakládá jen izolované světy `t3-preview` a `t3-preview-metrics`, do kterých
  skripty stránky nevidí), dialog stránky zůstane otevřený pro toho, kdo v ní
  pracuje, a odpojení prohlížeč ani okna nezavře. Samotné připojení zapne
  domény CDP (Page, Runtime, Network, Log) ve všech stránkách prohlížeče, od
  první operace do zastavení serveru.
- **Server: pohled jiného Environmentu.** Agent, který přes SSH pracuje v jiném
  Environmentu, dostane odkaz na pohled jeho prohlížeče
  (`https://browser.<machine>.<org>.lazurio.io/t/<id>`, u osobního Environmentu
  `browser.<login>.lazurio.io`). Takový odkaz v `preview_open` host do prohlížeče
  tohoto Environmentu nenačte: pohled v pohledu by tento prohlížeč přihlásil do
  brány toho Environmentu. Pohled Lazuria na jiném originu, než jaký Environment
  uvádí v `link` z `lazurio browser link --json`, host zodpoví hned, bez
  prohlížeče i CLI: `tabId` té záložky, `visible: true` (pokud nežádá
  `open: false`), `view` a `message`, že ji člověk vidí v pravém panelu a agent
  ji ovládá přes `agent-browser` na tom Environmentu přes SSH, protože nástroje
  prohlížeče tohoto Environmentu na ni nedosáhnou. Každá jiná operace s touto
  záložkou (pojmenovanou i jako aktuální záložkou sezení) selže se stejnou
  radou, `preview_open` bez záložky se vrátí do okna vlákna v tomto prohlížeči a
  `preview_navigate` pohled jiného Environmentu nenačte. Zařízením, která vlákno
  ukazují, pošle server takovou záložku jako živou událost `foreign`; do souboru
  držitele ji nezapisuje, protože není tohoto hubu.
- **Záložky vlákna.** Záložky prohlížeče, které vlákno drží, žijí jen v jeho
  souboru držitele `$XDG_RUNTIME_DIR/lazurio-browser/holders/t3-<id vlákna>.json`
  (jméno je sezení agent-browser vlákna), který čte hub pohledu a podle něj
  záložku drží (LazurioPlatform F47 body 4 a 5). Vedle id je čas záznamu na
  hodinách bootu (`recordedAt`, hub ho ignoruje), takže restart, aktualizace ani
  pád T3 záložky neztratí; databáze T3 a její migrace zůstávají upstream. Server
  je drží v souladu s prohlížečem jako Launchpad: srovnává je s hubovým seznamem
  živých záložek `tabs.json` při startu, při jeho změně (sledováno, dávka změn je
  jedno srovnání), každých 30 s a před každým zápisem, a pustí jen to, co
  `keptTabs` dovolí: id, které chybí v seznamu tohoto bootu pořízeném po jeho
  záznamu. Chybějící nebo nečitelný seznam, seznam jiného bootu i chybějící
  hodiny bootu (mimo Linux) nepustí nic; nástěnné hodiny se nikde nečtou. Každý
  zápis nejdřív soubor znovu přečte a nečitelný soubor nikdy nepřepíše: jeho
  záložky zůstávají, podržení i puštění odpoví 503. Vlákno drží nejvýš 128
  záložek; další podržení odmítne (409) a žádnou kvůli němu nezahodí. Soubor bez
  záložek smaže. Kód je v `apps/server/src/lazurio/`: `holders.ts` je kopie
  pomocníků Platformy `src/browser/people/holds.ts` z 49d54c9 (pod licencí MIT,
  viz [Licence](./lazurio-fork-release.md#licence)) a jeho testy jsou její
  vektory, `threadTabs.ts` je služba, `threadTabsRoute.ts` cesta a
  `threadLifecycle.ts` jediný adaptér orchestrace.
- **Jak záložka do pásu vlákna přijde.** Podrží ji člověk (volba v Nové kartě,
  nová záložka stránky, odkaz v chatu, Vrátit), otevře nebo převezme ji
  `preview_open`, nebo sezení agent-browser vlákna `t3-<id>` naváže jinou záložku
  (server sleduje `<socket dir>/t3-<id>.target` jako hub). Vazby nalezené při
  startu se nezapisují a vazba, která se po puštění záložky nezmění, ji nevrátí:
  vrátí ji jen nové okno agenta nebo `preview_open`. Novou vazbu na záložku,
  kterou drží jiný pás nebo kterou jmenuje vazba jiného sezení, server do pásu
  nepřevezme, pokud ji pás vlákna už nemá (LazurioPlatform#974): agent-browser
  vazbu zapíše i po neúspěšném `tab <id>`, na záložku, kterou si čerstvý daemon
  při připojení vybral sám, třeba na záložku jiného agenta. Vazbu sezení, které
  Platforma označila jako neověřené (`$XDG_RUNTIME_DIR/lazurio-browser/unverified/<sezení>.json`,
  kontrakt C19), server do pásu nepřevezme vůbec, dokud značka nezmizí; pak ji
  posoudí jako každou novou vazbu (LazurioPlatform#989). Značky čte před
  vazbami i po nich a vazby přečte dvakrát: převezme jen vazbu, kterou žádné
  z obou čtení značek nezná a která se mezi oběma čteními nezměnila, takže ani
  vazbu přečtenou uprostřed ověřování nevezme za ověřenou. Adresář značek
  sleduje spolu s ostatními, a když ho nejde vypsat, nepřevezme žádnou novou
  vazbu.
- **Cesta pro web.** `GET /api/lazurio/thread-tabs?threadId=<id>` vrátí snímek
  nebo `{"available": false}` (s `&draft=1` i pro vlákno, které ještě není živé,
  tedy pás konceptu), `GET …/events?threadId=<id>` je SSE se snímkem
  hned a při každé změně (a s událostmi `foreign`), `POST …/hold` a
  `POST …/release` s `{threadId, tabId}`. Cesta se ověřuje jako ostatní HTTP
  cesty T3 (cookie, bearer nebo DPoP; požadavek s cookie z cizího originu
  odmítne pravidlo upstreamu #18509, EventSource bez Origin projde) a rozsahy
  jsou upstream rozsahy `preview.list`, `preview.open` a `preview.close`
  (`requiredScopeForRpcMethod`). Od v0.1.0 to je `orchestration:read` pro
  snímek a proud a `preview:operate` pro podržení a puštění (#9789), takže
  prohlížeč spárovaný na 0.0.45 záložky čte, ale do nového spárování je nedrží
  ani nepouští (403). Proud má
  `cache-control: no-cache, no-transform` a `x-accel-buffering: no`, takže ho
  komprese ani proxy nezdrží. Snímek nese u každé záložky `alsoHeldBy` (jiné
  pásy, které ji drží), `agent` (pracuje v ní agent: navázané sezení s živým
  démonem) a `revealRequest` (agent ji chce ukázat). Revize snímku roste s každou
  změnou pásu, i když ho žádné zařízení neodebírá, a stejná revize je stejný
  snímek; `epoch` je běh serveru, v novém začínají revize znovu.
- **Bez služby.** Bez absolutního `XDG_RUNTIME_DIR`, bez `T3CODE_LAZURIO_FOLDER`
  nebo dokud Environment prohlížeč nedeklaruje (`lazurio browser link --json`
  s `link`, stejná deklarace jako u hostitele nástrojů), je služba vypnutá: odpovídá
  `{"available": false}`, nic nezapisuje a web nechá upstream panel.
- **Web: záložky v pravém panelu.** Bez desktopového náhledu
  (`window.desktopBridge.preview`) a jen pro vlákna Environmentu, který stránku
  servíruje, sleduje stránka seznam vlákna a každé zařízení srovná svůj pás s
  tímtéž seznamem. Buddyho povrch pravý panel nemá, a tak seznam nesleduje a odkaz
  v rozhovoru otevře v nové záložce prohlížeče (runbook, Okno Buddyho na společném serveru). Nové záložky přidá na konec v pořadí souboru a neotevře jimi
  zavřený panel; kde už záložku ukazuje, zůstává volbou zařízení (záložky jde
  přetahovat, i povrchy overlaye). Kde není vybraný žádný povrch, nebo vybraný
  zmizel, vybere první záložku prohlížeče jako upstream srovnání svého
  prohlížeče, takže se panel otevře na ní, a ne na prázdné Nové kartě vedle
  záložek, jejichž rámy by nenačetl (vlákno přijde do zobrazení až po tom, co
  agent stránku otevřel). Povrch je `environment-browser:<ID>` (id
  velkými písmeny) bez adresy; rám ukazuje `<origin pohledu>/t/<ID>` s originem
  ze snímku. Jen záložka jiného Environmentu má uloženou adresu (`view`). Čekající
  podržení srovnání nezahodí, pozůstatky lazurio.7 (vlastní záložka vlákna, nové
  záložky na holém originu pohledu, adresy tohoto Environmentu) zahodí. Snímek
  s `available: false` nechá pás, jak je. Zařízení vezme jen snímek, který není
  starší než poslední přijatý z téhož běhu serveru (nový `epoch` začne znovu,
  opuštěný se nevrátí), takže opožděná odpověď na POST nevrátí pás, který už
  změnil proud.
- **Panel se otevře sám jen na žádost serveru.** Základem je první snímek po
  načtení stránky, po restartu serveru a po návratu na vlákno, které člověk
  opustil; každá novější `revealRequest` otevře inline panel na své záložce
  jako automatická změna (`openProactive` s `activateExisting`, protože záložku
  už do pásu přidalo srovnání; volba člověka mezitím má přednost).
  Panel se tedy otevře na `preview_open` (pokud nežádá `open: false`) a na nové
  okno agenta, ne na každé kliknutí agenta. Na úzké obrazovce, kde je panel
  sheet přes chat, se sám neotevře.
  - Zda člověk vlákno opustil, rozhodne trasa routeru ve chvíli, kdy se pohled
    vlákna zavře (`routeShowsThread`). Ukazuje-li trasa dál totéž vlákno
    (vlastní trasu vlákna, nebo trasu konceptu, ze kterého vzniká), šlo jen o
    nové připojení: ChatView se připojil znovu, koncept se stal vláknem, nebo se
    znovu načetl shell. Zařízení si pak pamatuje, co vidělo, a `revealRequest`,
    která přišla bez otevřeného proudu, panel otevře.
  - Po Nastavení nebo jiném vlákně je první snímek opět základ: stránka, kterou
    agent ukázal mezitím, panel neotevře.
- **Nová karta.** Kde shell Environmentu definuje `<lazurio-new-tab>`, server
  záložky vlákna drží a vlákno je Environmentu stránky, otevře „+“ místo upstream
  nabídky záložku Nová karta (`environment-browser:new-tab:<uuid>`) a prázdný
  panel místo upstream seznamu ukáže Novou kartu. „+“ je jako v upstreamu vidět
  při každém otevřeném panelu, i prázdném vedle Nové karty, a Mod+T místo
  upstream nabídky otevře další Novou kartu, jednu na stisk. Element rámuje stránku
  Launchpadu `/new-tab` (adresa, Přehled, nástroje) s atributy `strip` a `tools`
  a řekne, čím se karta stala: stránka nebo záložka prohlížeče (adresa na originu
  pohledu vlákna) se z karty stane na jejím místě a vlákno ji podrží, záložka,
  kterou pás už má, přijde dopředu; nástroj spustí upstream akci „+“ a povrch,
  který otevře, zaujme místo Nové karty. Nástroje jsou dostupné upstream akce „+“
  bez Browser, který adresní řádek nahrazuje, s jejich písmeny. Písmena fungují,
  když je Nová karta vidět a fokus je v dokumentu T3; v rámu je předává stránka.
  Nová karta je ohlašuje v `data-surface-launcher-keys` jako spouštěč upstreamu
  (#22898), protože composer při psaní běží dřív a jinak by je vzal.
  Bez elementu (starší Platforma) zůstává upstream nabídka, Mod+T i prázdný stav
  a Browser je ve webu nedostupný, protože server serverový prohlížeč
  neinzeruje.
- **Rozepsané vlákno** (Lazurio/t3code#53, varianta 1, kterou uživatel zvolil
  2026-11-17). Koncept ještě není vlákno serveru: proud záložek by odpověděl
  404, který EventSource znovu nezkouší, a koncept si po první zprávě nechá
  stejný ref vlákna. Proto koncept proud neotevře; jednou přečte svůj pás
  (`&draft=1`), takže Nová karta dostane `strip` a rámy origin pohledu, a „+“
  i prázdný panel otevřou Novou kartu jako ve vlákně. Záložky, které se
  v konceptu otevřou, patří jen zařízení (`local`): server je nedrží, takže
  skončí 30 s po posledním divákovi (F39 bod 9). × nabídne Vrátit jako ve
  vlákně, ale × ani konec záložky nic neposílá. Jakmile ho ChatView přestane označovat za koncept, vlákno podrží
  záložky konceptu, které pás ještě má, dřív, než se otevře proud: čekající
  podržení první snímek nezahodí. Odmítnuté podržení nechá záložku jen
  zařízení jako jindy. Koncept opuštěný bez zprávy nedrží nic. Kde Environment
  prohlížeč nemá, zůstane upstream prázdný stav.
- **× pustí záložku jen pro toto vlákno.** ×, prostřední tlačítko i Zavřít,
  Zavřít ostatní, Zavřít vpravo a Zavřít vše pošlou release. Jeden toast (i pro
  Zavřít vše) řekne podle snímku, co se stane: pracuje-li v záložce agent,
  zůstává otevřená; drží-li ji Apps nebo jiné vlákno, zůstává tam; jinak se
  zavře v Environmentu po 8 s milosti hubu. **Vrátit** (7 s) vrátí záložku na
  její místo a podrží ji znovu (nový záznam), tedy uvnitř té milosti. Zavření
  poslední záložky zavře panel jako upstream. Do upstream paměti zavřených
  záložek (#15207) se tyto povrchy, Nová karta ani záložka jiného Environmentu
  nezapisují: Mod+Shift+T je přeskočí a cestou zpět zůstává Vrátit. Novější
  záměr se záložkou (×, Vrátit, odkaz) zruší opakování staršího POST i účinek
  jeho odpovědi.
- **Sdílená záložka.** Šedá tečka u ikony záložky a její tooltip řeknou, že je
  sdílená a kde dál je: pás `launchpad` je „Apps“, `t3-*` vlákno se svým názvem,
  jiný pás jeho label; modrá tečka a tooltip řeknou „pracuje tu agent“. Řádek
  pod lištou pohledu panel nemá. Česky, má-li prohlížeč češtinu, jinak anglicky.
- **Odkaz do panelu.** Prostý klik levým tlačítkem na odkaz v chatu na jednu
  vzdálenou záložku tohoto Environmentu, přesně `https://<host>/t/<32 hex číslic>`
  na originu pohledu ze snímku vlákna, otevře záložku v pravém panelu jako povrch
  `environment-browser:<ID>` místo nové záložky prohlížeče a vlákno ji podrží. Cmd, Ctrl, Shift,
  Alt a prostřední tlačítko otevřou odkaz jako dřív. Overlay poslouchá kliknutí
  na dokumentu ve fázi capture a bere jen odkazy v řádcích časové osy chatu
  (`[data-timeline-root]`); jen u nich volá `preventDefault`. Origin pohledu zná
  stránka až z prvního snímku vlákna; do té doby odkaz otevře novou záložku
  prohlížeče.
  Stejně se otevře odkaz na záložku jiného Environmentu: přesně
  `https://browser.<labels>.lazurio.io/t/<32 hex číslic>` bez portu, ne na
  originu pohledu tohoto Environmentu ani na sesterském hostu stránky (aplikace
  Environmentu a jeho pohled jsou sourozenci pod jednou doménou), takže ho
  stránka pozná i bez odpovědi Environmentu.
- **Záložky ze stránky** (rozhodnutí 0191 bod 12, F47 bod 6). Pohled v rámu
  posílá rodiči `lazurio-browser:info` s adresou a titulkem své záložky,
  `lazurio-browser:new-tab` s adresou `/t/<id>` záložky, kterou stránka otevřela
  jako novou (odkaz s `target=_blank`), a `lazurio-browser:closed`, když jeho
  záložka skončila. Panel bere jen zprávy, jejichž `event.source` je jeho vlastní
  rám a `event.origin` je origin pohledu v rámu. Nová záložka stránky přibude v
  panelu jako povrch `environment-browser:<ID>` a vlákno ji podrží; přepne se na
  ni, jen když stránka byla vidět (jinak přibude na pozadí, typicky práce
  agenta), a tutéž vzdálenou záložku panel neotevře dvakrát. Adresa musí být
  přesně `https://<host>/t/<32 hex číslic>` na originu rámu, bez přihlašovacích
  údajů, query a fragmentu. Skončená záložka hned zmizí, vlákno ji pustí a
  starší snímek ji nevrátí (bez Vrátit, záložka už není). Záložka panelu ukazuje
  místo „Browser“ titulek, který pohled hlásí (jinak host adresy stránky);
  titulky žijí jen v paměti stránky. Pás je kompilovaný (React Compiler), proto
  do něj titulky jdou jako vstup háčku `useRightPanel`, nikdy čtením úložiště
  při vykreslení.
- **Záložka jiného Environmentu.** Je nezaměnitelně označená barevným okrajem;
  ten Environment jmenuje čip v liště jeho pohledu. Kde se pohled nenačte
  (níže), jmenuje ho nad výzvou k přihlášení prvek shellu
  `<lazurio-environment environment="<id>" lang>` (LazurioPlatform F39, dodatek
  z 2026-10-12): stejným jménem, znakem a řádkem „pro koho“ jako přepínač jeho
  aplikací, ze stavu shellu této stránky. Id je host pohledu mezi `browser.` a
  `.lazurio.io` (`viewEnvironmentId`, například `vm-01.acme` nebo `example-person`).
  Vlastní pravidlo pojmenování fork nemá. Dokud shell stránky ten Environment
  nezná, a na Platformě bez prvku, ukáže prvek jen „Prohlížeč jiného
  Prostředí“. Jazyk volí overlay jako
  pohled sám, podle jazyka prohlížeče (`cs`). Rám posílá
  `referrerPolicy="origin"`, podle kterého pohled jiného Environmentu dovolí
  zarámování T3 nebo Launchpadu (změna LazurioPlatform). Když pohled do 4 s od
  načtení rámu (15 s, když se nenačte) neohlásí svou záložku, typicky bez
  sezení v bráně toho Environmentu, ukáže panel „Přihlaste se do prohlížeče
  tohoto Prostředí“ s otevřením pohledu v nové záložce a Reload: přihlašovací
  stránka Lazuria se v rámu nevykreslí. Pohled otevře v nové záložce i menu záložky.
- **Rámy zůstávají připojené.** Dokud pravý panel ukazuje vlákno, má každá jeho
  záložka prohlížeče Environmentu svůj rám připojený, i když je vpředu jiná
  záložka nebo jiný povrch (diff, terminál, soubory), kvůli okamžitému
  přepínání. Záložky drží vlákno, ne rámy. Skryté rámy jsou neviditelné a
  `inert`, ale drží velikost panelu (`visibility`, ne `display: none`): pohled
  nastavuje vzdálenému oknu velikost své plochy a rám bez layoutu by okno
  zmenšil na 200×150, i okno agenta. Zavřením panelu nebo přechodem do jiného
  vlákna se rámy odpojí. Cena: dokud je panel otevřený, drží každá skrytá
  záložka živý přenos; snímky chodí, jen když se stránka překreslí. Nová karta
  je připojená, jen když je vpředu.
- **Rám.** Pohled je v `<iframe>` s
  `allow="clipboard-read; clipboard-write; fullscreen"` a
  `sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals"`.
  `allow-same-origin` nechá pohled v jeho vlastním originu, proto se pohled na
  originu T3 odmítne. Záložka, kterou pohled otevře sám (jeho „Otevřít
  samostatně“), je díky `allow-popups-to-escape-sandbox` obyčejná záložka
  prohlížeče, ne sandboxovaná, jako z rámu Nové karty Platformy
  (`newTabFrameSandbox`).
- **Bez hlavičky, s menu záložky** (schváleno 2026-10-13). Nad pohledem není
  hlavička ani řádek o sdílené záložce: jedinou lištou je lišta pohledu, kterou
  servíruje Platforma Environmentu (čip Environmentu, zpět, vpřed, obnovit,
  adresa; od jejího příštího vydání i Kvalita obrazu a v rámu „Otevřít
  samostatně“). Menu záložky v pásu (pravé tlačítko) má u záložky prohlížeče
  Environmentu kromě Nové karty před upstream položkami Close, Close others,
  Close to the right a Close all ještě „Open in new tab“ (pohled té záložky
  v nové záložce prohlížeče, `noopener`) a „Reload“ (nový rám jejího pohledu,
  i když záložka není vpředu); bez adresy pohledu jsou nedostupné. Jsou
  anglicky jako ostatní položky toho upstream menu; plochy, které overlay
  vlastní, mluví jazykem prohlížeče. Přihlašovací stránka brány se po vypršení
  přihlášení v rámu nevykreslí: ven vede „Open in new tab“ z menu záložky.
- **Archivace a smazání.** Archivace i smazání vlákna smaže jeho soubor
  držitele (i nečitelný) a démona sezení agent-browser vlákna požádá o
  ukončení na jeho vlastním socketu `<socket dir>/t3-<id>.sock`
  (`__agent_browser_internal_shutdown`, které posílá i CLI agent-browseru před
  restartem démona). Žádnému procesu nepošle signál podle pid, takže zastaralý
  `.pid`, jehož číslo má teď jiný proces nebo démon jiného sezení, nic
  nezastaví (LazurioPlatform#348). Když na socketu nikdo neposlouchá, démon
  neběží. Démon připojeného prohlížeče se odpojí, žádnou záložku nezavře a
  smaže svůj `.pid`, takže vazba pro hub přestane počítat. Příkaz
  `agent-browser close` se nevolá, protože by démona nejdřív spustil.
  T3 nikdy nezavírá záložku sám: záložka, kterou drží Apps nebo jiné
  vlákno nebo ji někdo sleduje, žije dál, jiná skončí po 8 s milosti hubu.
  Obnovení z archivu nic nevrátí. Podržení a archivace jdou jednou frontou
  zápisů a podržení se těsně před zápisem znovu ujistí, že vlákno žije a není
  archivované, takže archivovanému vláknu soubor nikdy nevrátí. Při startu (po
  připravenosti příkazů, tedy i po importu vláken V1) server smaže soubory a
  zastaví démony vláken, která už nežijí, třeba archivovaných za výpadku; jména mimo `t3-` nikdy nemění. Hodinu nečinnosti démonů
  nastavuje Platforma (`idleTimeout` v `~/.agent-browser/config.json`,
  LazurioPlatform#326), ne T3. Adaptér orchestrace `threadLifecycle.ts` čte od
  v0.1.0 `OrchestratorV2`: doménové události (`streamDomainEvents`, po chybě se
  k proudu za 1 s přihlásí znovu) a stav vlákna (`getThreadShell`; archivované
  ani smazané vlákno nežije). Upstream při smazání zavírá jen svá sezení náhledu
  (`preview.cleanup`) a při archivaci nic, soubory držitelů a démony
  agent-browser proto obsluhuje jen overlay. Vlákna importovaná z V1 si
  nechávají id, takže soubory držitelů z 0.0.45 platí dál.
- **Co se nemění.** Desktop s `desktopBridge.preview` se nemění: žádný proud
  záložek, Browser je jeho vlastní prohlížeč. Mobilní aplikace a app.t3.codes
  pro Environment Lazuria žádný prohlížeč nemají, protože server serverový
  prohlížeč neinzeruje. Záložky vlákna jim server drží dál, jen je neukazují.
  Na úzké obrazovce je pohled ve stejném sheetu pravého panelu. Mod+Shift+T
  záložky prohlížeče Environmentu přeskočí (viz ×). Mod+Shift+J
  (`preview.toggle`) a odkazy otevírané v náhledu zůstávají jen desktopové; web
  na Mod+Shift+J ukáže upstream hlášku.

Upstream soubory overlay mění jen ve švech: `rightPanelStore.ts` (druh
povrchu, jeden člen povrchu, Nová karta jako jeho singleton, druh v
`openProactive`, jedna obecná akce `lazurio` a přeskočení těchto povrchů
v paměti zavřených záložek), `RightPanelTabs.tsx` (jedno volání háčku, „+“
a prázdný stav za podmínkou Nové karty, jeden řádek pro Mod+T, název záložky
s titulky rámů jako vstupem `surfaceTitle`,
ikona, tooltip jako komponenta overlaye v `RightPanelTab` a menu záložky),
`ThreadDetailsPanel.tsx` (jedno volání: v okně Buddyho skryje v detailech
vlákna řádky pro vývojáře, tedy Local checkout a pracovní strom, otevření
v editoru a skripty projektu, `buddyThreadDetailsVisibility`
v `buddySurfaceControls.ts`; v Chatu zůstávají), `ThreadDetailsItemsMenu.tsx`
(jedno volání: nabídka těchto detailů je v okně Buddyho nenabízí,
`buddyThreadDetailsItems`),
`ChatView.tsx` (jedno volání háčku s příznakem konceptu a obal kolem
`RightPanelSurfaceContent`, který drží rámy vedle povrchu v popředí; od v0.1.2
ho ChatView předává jednou jako children komponentě `ChatRightPanel`, #22700,
která ho dá `RightPanelTabs` v řádku i v listu),
`server.ts` (dekorátor `AgentScope`, brána serverového prohlížeče
upstreamu a jedna vrstva overlaye mezi cestami), `CodexAdapterV2.ts` a jeho
test (jedno rozšíření konfigurace vlákna Codexu), `terminal/Manager.ts` (sezení
v prostředí terminálu vlákna), `ServerEnvironment.ts`
(deskriptor bez `serverBrowser` na Environmentu Lazuria)
`toolkits/preview/tools.ts` (`view` a `message` ve výsledku `preview_open`
a věta o `view` v jeho popisu) a `toolkits/preview/handlers.ts` (open s cílem
drží `view`, od v0.1.7). Zbytek je ve složkách `apps/web/src/lazurio/`
a `apps/server/src/lazurio/`. Řádky časové
osy chatu poznává overlay podle atributu `data-timeline-root`, kterým je značí
upstream `MessagesTimeline.tsx`; kvůli prohlížeči se nemění. „Copy prompt link“
overlay skrývá v řádcích zpráv `TimelineUserMessageRow.tsx`
([odkazy na zadání upstreamu](#odkazy-na-zadání-upstreamu)).
Čtení adresy pohledu
(`browserView.ts`) mají server i web každý ve vlastní kopii: sdílení přes
`packages/shared` by vyžadovalo záznam v jeho mapě exportů a tu upstream
přepisuje každých pár dní. Jméno sezení zná jen server; web ho dostává ve snímku
(`strip`). Kontraktní test hlídá švy, to, že obě kopie čtení adresy jsou stejná
funkce, seznam i podržení jen z vlastního originu, zprávy jen z vlastního rámu,
to, že se adresa záložky tohoto Environmentu nikam neukládá, cestu overlaye s
upstream rozsahy a proudem bez komprese, jeden predikát Environmentu Lazuria
v bráně, deskriptoru i hostiteli, klientské id a 60 s hostitele, snímek
v režimu `display`, který engine pořád má, diagnostiku bez obsahu adres
`data:` a to, že hostitel ani upstream engine nepřidávají kontext, skript,
binding ani user agent. CI spouští testy všeho, co overlay mění, tedy i obou
jeho složek. Webové testy overlaye, které vykreslují React, běží v headless
Chromiu Vitestu (`*.browser.test.ts(x)`, #20797) a čistá logika zůstává
v unit testech; testy hostitele proti skutečnému Chromiu běží jen
s `LAZURIO_TEST_DEVTOOLS_ENDPOINT` (jednorázový headless Chrome s vlastním
profilem, nikdy prohlížeč, ve kterém někdo pracuje). Test enginu upstreamu
`ServerBrowserPage.test.ts` je v pevné bráně CI a spouští chrome-headless-shell,
který si CI instaluje.

## Odkazy na zadání upstreamu

**Varianta, kterou Organization Admin schválil pro `0.1.0-lazurio.4`
(Lazurio/t3code#77): skrýt.** Upstream od v0.1.0 sdílí zadání odkazem (#18454).
„Copy prompt link“ u každé odeslané zprávy, od v0.1.2 i u zprávy automatizace
(#22638), a v paletě příkazů (tam i „Copy prompt link with repo and model“) zkopíruje odkaz na hostovanou aplikaci
upstreamu `https://app.t3.codes/new?prompt=…` s textem zadání v adrese. Na
spravovaném Environmentu (`T3CODE_LAZURIO_FOLDER`) takový odkaz vlákno většinou
neotevře (přesně v bodu „Odkaz, který přijde“): nová vlákna začínají jen
v projektu Lazurio a Scratch server nenabízí. Web proto
tyto položky nenabízí tam, kde mizí „Add project“: když zná aspoň jeden
Environment a každý z nich je spravovaný (`everyEnvironmentManaged`). Vlastní
odkaz overlaye na připravené zadání (řádek 6), který text v adrese nenese, se
nemění.

- **Švy.** `TimelineUserMessageRow.tsx` (od v0.1.2 tam upstream přesunul řádky
  odeslaných zpráv, #22676): import a v obou řádcích, zprávy člověka i
  automatizace, odkaz postavený jen tam, kde ho háček `usePromptLinksOffered`
  nabízí (`usePromptLinksOffered() ? promptLinkFor(…) : null`); tlačítka čtou
  ten odkaz. Háček čte
  jednu odvozenou hodnotu pro celý chat, atom v
  `apps/web/src/lazurio/managedPromptLinks.ts`, takže se zpráva znovu vykreslí
  jen při změně odpovědi, ne s každou změnou konfigurace serveru. Stejný atom
  čte i „Add project“ v sidebaru (`useEveryEnvironmentManaged`), který od v0.1.1
  Environmenty k dispozici nemá (#20396), takže obě položky drží jedno pravidlo.
  `CommandPalette.tsx`: jedna podmínka ve vstupu obou položek (`promptLinkInput`).
  Kontraktní test hlídá obojí, jeden atom pro obě položky a to, že odkaz ke
  sdílení web staví jen na těchto dvou místech.
- **Odkaz, který přijde.** Stránku odkazu `/new` (`NewThreadLinkView.tsx`)
  overlay nemění. Na spravovaném Environmentu skončí odkaz bez `repo` hláškou
  „None of your machines can start a thread without a project right now.“, pokud
  Scratch nenabízí jiný Environment. Odkaz s `repo`, které odpovídá projektu
  z historie, otevře neodeslaný koncept se zadáním v projektu Lazurio, kam nová
  vlákna přesměrovává `useHandleNewThread.ts`. Bez takového projektu stránka
  nabídne Clone, který stráž složky odmítne („In this Environment, the Lazurio
  project is the Lazurio Folder itself.“), a „Use without project“ dopadne
  jako odkaz bez `repo`.
- **Co se nemění.** Desktopová a mobilní aplikace jsou upstreamu a položky
  nabízejí dál.

## Párování prohlížeče

**Rozhodnutí Admina 2026-10-17: Environment páruje svůj prohlížeč sám.**
Nahrazuje pravidlo z 2026-09-21 (LazurioPlatform DEV-6616), že přímá návštěva
ukáže párovací stránku T3 a fork zůstává beze změny. Do té doby se spároval jen
prohlížeč, který přišel přes Chat z Launchpadu (jednorázový token na 60 s
a `/pair#token=…`); záložka, přepínač shellu, Dashboard i Chat jiného
Environmentu skončily na párovací stránce.

- **Jak se prohlížeč spáruje.** Stránka bez platného sezení T3 se při načtení
  zeptá vlastního originu: `GET /.lazurio/chat/pairing`
  s `credentials: "same-origin"`, `redirect: "error"` a `cache: "no-store"`.
  Brána Lazuria ho z originu T3 po své admisi (přihlášení účtem Lazuria) předá
  Launchpadu Environmentu. Ten vydá jednorázový údaj příkazem
  `t3 lazurio pairing` a odpoví přesně
  `{"kind": "chat-pairing", "credential": "<údaj>", "expiresAt": "<čas>"}`
  (`expiresAt` je volitelné, údaj `[A-Za-z0-9_-]{8,128}`, jiné klíče ne).
  Stránka ho vymění jako každý jiný bootstrap údaj (`bootstrapServerAuth`), bez
  přesměrování a bez nového načtení, takže člověk token neuvidí a hluboký odkaz
  zůstane. Cokoli jiného (`index.html` T3 mimo Lazurio nebo se starší
  Platformou, jiný stav, přesměrování, chyba sítě, žádná odpověď do 5 s) nespáruje
  nic a stránka pokračuje jako upstream na párovací stránku.
- **Kdy se ptá.** Údaj z odkazu (`/pair#token=…` i `#token=…`) a údaj desktopové
  aplikace mají přednost: Environmentu se stránka zeptá jen bez obou. Desktopová
  aplikace se neptá nikdy (má vlastní bootstrap údaj), stránka přes holé HTTP
  také ne (brána Lazuria servíruje T3 jen přes HTTPS) a stránka s platným
  sezením nikdy.
- **Rozsahy operátora.** `t3 lazurio pairing` vydá upstream jednorázový grant
  stejnou cestou jako `t3 auth pairing create` (`createPairingLink`) se
  standardními klientskými rozsahy upstreamu bez `relay:write`
  (`OPERATOR_PAIRING_SCOPES`). Od v0.1.1 obsahují standardní rozsahy i
  `access:read` a `access:write` (#20432), takže je to stejných 15 rozsahů ve
  stejném pořadí jako na v0.1.0. Settings → Connections proto ukáže Authorized
  clients a dovolí vytvořit párovací odkaz (níže). Nikdy `relay:write` ani
  `relay:configure`: T3 Connect by byl veřejnou cestou kolem brány a tailnetu.
  Sezení nesmí delegovat rozsah, který samo nemá, takže `relay:write` ani
  `relay:configure` nemá ani žádný odkaz z Connections. Týmové Environmenty
  dostanou totéž. Veřejné sdílené
  Environmenty dostanou od Launchpadu standardní párování s výslovnými rozsahy,
  13 standardních rozsahů v0.1.0, tedy bez `access:*` a `relay:write`
  (LazurioPlatform#583): výchozí udělení `t3 auth pairing create` je od v0.1.1
  širší (#20432). To rozhoduje Launchpad, ne fork. Příkaz má volby
  `--base-dir`, `--ttl`, `--label`, `--lease-id`, `--session-ttl`, `--session-expires-at`
  a `--json` a vypíše JSON přesně jako `t3 auth pairing create --json` (`id`, `credential`,
  `label`, `scopes`, `expiresAt`), takže ho Launchpad čte stejně. S `--lease-id <id>`
  (`[A-Za-z0-9_-]{16,128}`) a volitelným `--session-ttl <délka>` (`1s..24h` v celých sekundách)
  nebo vzájemně výlučným `--session-expires-at <ISO-UTC>` (striktní UTC timestamp končící `Z`
  nebo `+00:00` v horizontu nejvýš `24h`) se bez migrace SQLite do `auth_pairing_links.subject`
  zapíše `lazurio-native-lease:<id>` (případně se sufixem `;ttl=<sekundy>` nebo `;exp=<epochMs>`).
  Při spotřebování v `EnvironmentAuth` se sufix odebere, sezení dostane čistý subject
  `lazurio-native-lease:<id>` viditelný v `t3 auth session list --json` a u `;exp=` se při
  spotřebování v okamžiku `now >= exp` výměna fail-closed odmítne; jinak dostane sezení přesný
  absolutní termín `auth_sessions.expires_at = exp` (nikoli `now + ttl`) a u DPoP se obnova
  krátkých tokenů ořezává k aktuálnímu `auth_sessions.expires_at` bez jeho prodlužování
  v `SessionStore.renew`. Aktivní nativní lease prodlužuje na místě příkaz
  `t3 lazurio lease-extend [--base-dir <dir>] --lease-id <id> --expires-at <ISO-UTC> [--json]`,
  který přijme jen budoucí UTC timestamp nejvýš `300s` po `now` (rozhodnutí 0252), posune
  `auth_sessions.expires_at` vpřed pouze u živých sezení (`revoked_at IS NULL AND expires_at > now`)
  se stejným subjectem a nikdy neoživí odvolané ani vypršelé sezení ani nezkrátí delší platnost;
  živé WebSockety sledující `SessionStore.awaitInvalidation` při prodloužení zůstanou připojené
  a po zastavení prodlužování se samy zavřou při dosažení `auth_sessions.expires_at` i bez volání
  `revoke`. `t3 lazurio capabilities` uvádí `"operatorPairing": true`, `"nativeLeaseBinding": true`
  a `"nativeLeaseExtend": true`; podle nich Launchpad pozná T3, které příkaz, vazbu na lease
  i omezené prodlužování má.
- **Původní klienti T3.** Odkaz ze Settings → Connections může mít nejvýš
  rozsahy daného sezení. Sám o sobě nezajišťuje vstup přes bránu ani
  [podporu Desktopu a Mobile](./lazurio-fork-release.md#desktop-a-mobil-proti-serveru-z-forku).
  Web a stávající Lazurio App ruční párování T3 nevyžadují.
- **Šev.** Upstream `apps/web/src/environments/primary/auth.ts` nese jedno volání
  v `bootstrapServerAuth`: `fetchEnvironmentPairingCredential`
  jako třetí zdroj údaje za odkazem a desktopovou aplikací. Kód je
  v `apps/web/src/lazurio/environmentPairing.ts` a `apps/server/src/lazurio/cli.ts`.
  Kontraktní test hlídá dotaz jen z vlastního originu přes HTTPS bez
  přesměrování a mimo desktop a rozsahy operátora bez `relay:write`.
  Odkaz `/pair#token=…` se nemění a uložený grant nahradí dál.

## Kdo jednal: Buddy

**Rozhodnutí 0210, večerní dodatek, bod 5 (řádek 27, plán DEV-6676).** Co Buddy
napíše nebo schválí ve vlákně, nese viditelnou značku „Buddy za <jméno
uživatele>“, anglicky „Buddy for <jméno>“. Kroky uživatele samotného žádnou
novou značku nemají. Druh `delegace` pro dřívější službu, která Buddyho budila,
overlay po jejím vyřazení z provozu (2026-12-08) odebral; jeho popis zůstává
v historii Gitu.

- **Kdo jedná, nese sezení.** Tvrzení (`ActingSender`, `lazurio/actingSender.ts`)
  má uzavřenou sadu druhů: `buddy` se jménem uživatele `for` (1 až 64 znaků na
  jednom řádku, bez řídicích, formátovacích a oddělovacích znaků) a volitelným
  českým tvarem po „za“ `forAccusative`. Volný štítek
  neexistuje: s ním by se jakékoli sezení mohlo vydávat za uživatele. Tvrzení je
  podepsané v tokenu sezení jako `act`, vedle stropu režimu `rtc`
  (`SessionStore.ts`). Do tokenu vydaného bez něj ho přidat nejde a tvrzení, které
  značka nenese, se nevydá ani neověří.
- **Jak ho dostane CLI.** Agentní příkazy (`t3 thread`, `t3 request`, `t3 queue`,
  `t3 events`) ho čtou z prostředí: `T3CODE_ACTING_SENDER=buddy` s
  `T3CODE_ACTING_FOR` a volitelně `T3CODE_ACTING_FOR_ACCUSATIVE`. Obě sezení příkazu (na `/mcp` i na
  ploše uživatele) pak tvrzení nesou. Prázdná hodnota je jako nenastavená, stejně
  jako u ostatních proměnných T3. Cokoli jiného příkaz odmítne (`invalid_request`,
  kód 1) dřív, než cokoli přečte nebo zapíše, takže špatně nastavený agent selže
  nahlas a nejedná bez značky. Proměnné nastavuje prostředí Buddyho,
  nikdy služba T3: agenti vláken, které T3 spouští, by je zdědili.
  `t3 lazurio capabilities` uvádí `"actingSender": true`.
- **Odkud ho čte server.** Ze sezení, nikdy z příkazu ani z textu zprávy: klient
  MCP ho má ve svém vyvolání (`McpOAuth.ts` ho přenese do
  `McpInvocationContext`) a plocha uživatele spouští dispatch jako své sezení
  (jedno volání `actingAs` v `ws.ts`). Agent uvnitř vlákna T3 volá nástroje jako
  své vlákno, ne jako klient, takže tvrzení mít nemůže.
- **Co se zapíše.** Dekorátor orchestrátoru upstreamu (`recordSteps`, jedno
  obalení v `orchestration-v2/runtimeLayer.ts`) zapíše krok, jen když dispatch
  sezení s tvrzením prošel a sám commitnul právě tu zprávu (`message.updated`)
  nebo vyřízení právě té žádosti (`runtime-request.updated` se stavem
  `resolved`). Kroky jsou zpráva (`t3 thread launch` a `send`) a rozhodnutí
  otázky nebo žádosti o oprávnění (`t3 request respond`, `approve`, `deny`).
  Pozdní rozhodnutí, které T3 odmítne, protože uživatel rozhodl dřív, nezapíše
  nic. Zprávy T3 samotného (automatizace, oznámení, pokračování, agent jiného
  vlákna) nejsou krokem nikoho, ani když jedou v dispatchi Buddyho.
- **Znovu poslané command id.** Na command id, které už přijal, T3 odpoví
  událostmi dispatche, který ho commitnul (`Orchestrator.ts`, a `EventSink.ts`
  pro dispatch, který ho commitne mezitím). Ten mohl patřit jinému sezení:
  vlastnímu `t3` uživatele se stejným `--idempotency-key`, nebo komukoli, kdo id
  zná. Dekorátor proto počítá jen události vlákna novější než jeho poslední
  událost na začátku dispatche (`getThreadEventSequence`) a nezapíše nic, když
  mezitím běžel jiný dispatch téhož command id. Takový krok značku raději ztratí,
  než aby dostal cizí. Opakování téhož sezení proto nic podruhé nezapíše a
  značka kroku se nikdy nezmění.
- **Kde to leží.** Jeden řádek JSON na krok v
  `<state dir>/lazurio/acting-senders/<SHA-256 id vlákna>.jsonl` (soubor `0600`,
  složka `0700`). Přežije restart a aktualizaci; databáze T3 a její migrace
  zůstávají upstreamu. Řádek useknutý pádem se přeskočí. Platí první řádek
  kroku: další se k němu nezapíše, a kdyby v souboru byl, čtení ho přeskočí.
  Zápis, který selže, dispatch nezmění (příkaz už prošel), jen značka chybí.
  Smazání vlákna záznam nemaže; je malý a bez vlákna se nikde neukáže.
- **Cesta pro web.** `GET /api/lazurio/acting-senders?threadId=<id>` vrátí
  `{"at", "messages": [{"messageId", "sender"}], "requests": [{"requestId",
  "sender"}]}` s `cache-control: no-store`; 400 bez id vlákna, 503 nečitelný
  záznam. Ověřuje se jako ostatní cesty overlaye (`routeAuth.ts`) s rozsahem
  čtení vlákna z tabulky upstreamu (`orchestration:read`). Krok se zapíše až po
  commitu, takže web by mohl zprávu vidět dřív než její záznam. Cesta proto až
  dvě sekundy počká na běžící dispatche vlákna se sezením s tvrzením a `at`
  řekne, do kdy je odpověď úplná: nikdy ne za začátkem dispatche, který ještě
  běží. Dekorátor a cesta proto berou tutéž vrstvu úložiště, kterou T3 sestaví
  jednou.
- **Web.** Ptá se jen u řádků, které Buddy mohl napsat nebo rozhodnout: u zprávy, kterou agent poslal zvenku vlákna (upstream ji bez
  odesílajícího vlákna složí do řádku „Agent“), a u otázky nebo žádosti o oprávnění,
  kterou někdo rozhodl. Pro vlákno pošle jeden dotaz a ještě jeden pro řádky,
  které odpověď nepokryje (mezitím přibyly, nebo je zdržel dispatch, který ještě
  běžel); řádek starší než `at` bez záznamu je uživatele nebo T3.
- **Co se ukáže.** Řádky vlákna prochází jeden šev v `MessagesTimeline.tsx`
  (`useLazurioActingSenderRows` hned za `useStableRows`), takže se zpráva, která na
  odpověď ještě čeká, neukáže nikde, kde se řádky kreslí, ani v minimapě vlákna. Zpráva od agenta
  zvenku vlákna se ukáže, až ji odpověď pokryje: od Buddyho se značkou „Buddy za
  …“ místo štítku „Agent“ ve složeném řádku (`TimelineUserMessageRow.tsx`), bez
  záznamu se štítkem upstreamu. Skupiny tahů (například „Worked for…“)
  zůstanou, jak je T3 spočítal. Čekání
  má strop pět sekund (`ACTING_SENDER_WAIT_MS`); zprávu, kterou žádná odpověď
  nepokryje, pak ukáže, jak ji ukazuje upstream. Server, který záznam nevrátí
  (starší T3 bez cesty, chyba), se pro to vlákno už neptá a vlákno ukáže hned
  jako upstream. Zprávy uživatele samotného, T3, automatizací a agentů jiných
  vláken nikdy nečekají. U rozhodnuté žádosti stojí vedle času „Buddy za …“, když
  ji rozhodl Buddy; jinak nic. Česky, má-li prohlížeč češtinu (`prefersCzech`),
  jinak anglicky. Jen pro vlákna Environmentu, který stránku servíruje, jako
  záložky prohlížeče; ostatní vlákna ukazují vše jako upstream.
- **Co se nemění.** Mobilní aplikace je upstreamu a ukazuje dál upstream text
  bez značky. Desktopová aplikace obaluje web, takže by měla značit stejně
  (neověřeno). Úprava zprávy ve frontě, přerušení běhu a další kroky značku
  nedostanou (jen zpráva a rozhodnutí). `t3 thread read` ji agentům zatím
  neukazuje.

Hranice je celý Environment (rozhodnutí 0172): kdo smí vydat sezení z T3 home,
vydá i sezení s tvrzením. Mechanismus zaručuje, že značka nevznikne bez sezení,
které jedná jako Buddy; že ho dostanou jen oni, drží proces (kdo
proměnné nastavuje). Švy: `SessionStore.ts` (tvrzení `act`), `EnvironmentAuth.ts`
(`actingSender` při vydání, v ověřeném sezení klienta MCP i plochy uživatele),
`McpOAuth.ts` a `McpInvocationContext.ts` (tvrzení ve vyvolání klienta MCP),
`ws.ts` (jedno volání `actingAs`), `runtimeLayer.ts` (jedno obalení
`recordSteps`) a ve webu `MessagesTimeline.tsx` (řádky vlákna),
`TimelineUserMessageRow.tsx` (popisek složené zprávy agenta) a
`TimelineWorkEntryRow.tsx` (značka vedle rozhodnuté žádosti). Zbytek je v `apps/server/src/lazurio/actingSender*.ts`
a `apps/web/src/lazurio/` (`actingSender.ts`, `LazurioActingSender.tsx`).
Kontraktní test hlídá švy; `actingSenders.test.ts` hlídá odmítnutí dřív než
úspěch, `actingSendersReplay.test.ts` na skutečném orchestrátoru upstreamu hlídá
znovu poslané command id a `agentCli.test.ts` spouští skutečné CLI proti
skutečnému `/mcp` a ploše uživatele až po cestu, kterou čte web.

## Jednosměrná politika propojení Prostředí (`Personal -> Work -> Team`)

**Řádek 38.** Na spravovaných Prostředích Lazuria platí jednosměrný graf
propojení: Osobní Prostředí se připojuje ven jen na Pracovní Prostředí (a pro
přechodové upgrady i na starší server bez pole `lazurioEnvironmentTier`),
Pracovní Prostředí přijímá spojení a připojuje se ven jen na Týmové Prostředí
(nebo výslovně povolený cíl servisního spojení), a Týmové Prostředí spojení jen
přijímá a nikdy se nepřipojuje ven.

- **Klasifikace hostitele (`apps/server/src/lazurio/peerLinkPolicy.ts`).**
  Politika čte jednou `/etc/lazurio/lazurio.machine.json` (`lazurio.machine.v1`)
  a ověřuje všechna povinná pole identity a provenance (`schema_version`,
  `account: null`, `machine.{id,kind,name,vmid}`, `operator`, `installed`,
  `host` odpovídajícího druhu, `network` na `personal-vm`, `owner`,
  `owner.assignment`, `assignment_receipt` u `source: "auth"` a volitelné
  `relationships.zone`), aniž by zavřeným `hasOnlyKeys` odmítala budoucí
  aditivní klíče v handover dokumentech: chybějící soubor znamená `"unmanaged"`
  (chování upstreamu beze změny), platný `personal-vm` dává `"personal"`,
  platný `workspace-vm` s `owner.assignment.kind === "team"` dává `"team"` a s
  výslovným `owner.assignment.kind` v `{ "operator", "automation", "services" }`
  dává `"work"`. `workspace-vm` bez výslovného `owner.assignment` (s `owner.team`
  i bez něj), nečitelný, neúplný, rozbitý, rozporný nebo neznámý soubor selže
  bezpečně jako `"unknown"` (žádné příchozí ani odchozí propojení).
- **Deskriptor a capabilities (`packages/contracts/src/environment.ts`,
  `ServerEnvironment.ts`).** Spravovaný server hlásí volitelné
  `lazurioEnvironmentTier` (`"personal" | "work" | "team"`) a přepínače
  `peerLinks`, `linkClientPairing`, `peerLinkPairingCodes` a
  `linkPairingForLink` (na všech spravovaných Prostředích `false`).
- **Příchozí stráž (`EnvironmentAuth.ts`, `McpOAuth.ts`, `PeerClientPairing.ts`).**
  Na `personal` a `unknown` odmítá server registraci `MCP_PEER_LINK_SOFTWARE_ID`,
  vydání párovacího kódu s `purpose: "peer-link"`, schvalovací kód, vydání
  peer-link sezení i ověření existujícího peer-link tokenu — a to **před**
  `renewPeerLinkSession`, takže odmítnutý token nikdy neprodlouží své TTL
  v SQLite. Pro budoucí servisní spojení (`ServiceLinkPolicy`, ve výchozím stavu
  vypnuté) existuje oddělený hook, který neprodlužuje TTL ani nedovoluje odvozené
  párování.
- **Odchozí stráž (`PeerLinks.ts`, `cli/environment.ts`, `PeerClientPairing.ts`).**
  `PeerLinks` brání odchozím operacím na `team` a `unknown` a v obou cestách
  (`linkWith` před přihlášením i `resolve` nad existujícím záznamem v SQLite)
  ověřuje cílový tier přes `allowOutboundTarget`. `requestForLink` i `issue`
  s `request.link` jsou na všech spravovaných Prostředích zakázané.
- **Web (`apps/web/src/state/peerLinks.ts`, `environmentsMap.logic.ts`,
  `EnvironmentsMap.tsx`).** Na spravovaných Prostředích (`lazurioFolder` nebo
  `lazurioEnvironmentTier`) web potlačuje nabídky „Link back“ i „Link through“
  a nesonduje protější servery zbytečnými dotazy na seznam propojení.

## Česká lokalizace a výchozí jazyk (`cs.json`, `settings.ts`)

Overlay dodává kompletní český katalog `apps/web/src/i18n/translations/cs.json`
a nastavuje výchozí `language` v `packages/contracts/src/settings.ts` na
`"system"`. V běžném webovém Chatu má výslovná volba člověka přednost.
Při `"system"` přebírá Chat jazyk Apps aktivního Prostředí z volitelného
odběru `subscribeAppsLocale` rozhraní v1 už načteného shellu. Když údaj
chybí, včetně staršího shellu, použije první podporovaný jazyk prohlížeče,
jinak angličtinu. Změna jazyka Apps se projeví i po otevření stránky
a do osobní volby se nezapisuje. Bublina Buddyho dál používá jazyk své
hostitelské stránky. Všech 11 upstreamových mobilních překladových
katalogů (`apps/mobile/src/i18n/translations/{de,en,es,fr,ja,ko,pl,pt-BR,ru,sv,zh}.json`)
zůstává bajt po bajtu totožných s upstreamem (mimo `allowed_upstream_changes`);
11 upstreamových webových katalogů (`apps/web/src/i18n/translations/{de,en,es,fr,ja,ko,pl,pt-BR,ru,sv,zh}.json`)
zůstává klíč po klíči totožných s upstreamem s jedinou zapsanou výjimkou odebrání
dvou vyřazených klíčů (`e3548407052e9e12`, `5adabd515ad931c3`) podle pravidla forku
pro zdroje kvót v `docs/operations/lazurio-fork-release.md`. Fork proto nadále nepožaduje
upstreamové `vp run i18n:check`, ale hlídá pokrytí `cs.json` a přesnou čistotu obou
sad upstream katalogů přímo v `.github/workflows/lazurio-fork-ci.yml`,
`apps/web/src/i18n/locales.test.ts` a `scripts/lazurio-release-contract.test.mjs`.

## Selektivní offline obnova historie vlákna (`t3 lazurio history`)

Před obnovou zkontrolujte dostupnost příkazu v daném sestavení a
[hranice návratu](./lazurio-fork-release.md#rollback). Obnova jednoho vlákna
neřeší přechod mezi distribucemi.

**Lazurio/t3code#383.** Overlay přidává čistě v adresáři `apps/server/src/lazurio/`
(`historyArchive.ts`, `historyRecovery.ts`, `cli.ts`, `historyRecovery.test.ts`)
— bez jakékoli nové změny upstreamového souboru, bez nové databázové migrace a beze změny
kontraktu `t3 lazurio capabilities` — offline obnovu právě jednoho dokončeného
samostatného vlákna do existujícího ověřeného projektu na stejné verzi databáze:

- **Příkazy.** `t3 lazurio history export --thread <id> --out <adresář> [--base-dir <dir>] [--json]`,
  `t3 lazurio history restore --from <adresář> [--base-dir <dir>] [--dry-run] [--json]`
  a `t3 lazurio history recover [--base-dir <dir>] [--json]`.
- **Zámek a přesné profily schématu.** Všechny operace vyžadují vypnutý server přes
  `ServerOwnership.holdServerOwnershipLock` a ověřují přesnou shodu všech řádků
  `effect_sql_migrations` s podporovanými profily `0.1.10-lazurio.7` (96 migrací)
  nebo `0.1.14-lazurio.1` (130 migrací). Obnova běží jen v rámci téže verze
  (`0.1.10 -> 0.1.10`, `0.1.14 -> 0.1.14`), nikdy nespouští migrace nad cílovou databází
  a nepodporovaná schémata nebo meziverzní obnovy odmítá bez zápisu.
- **Export a izolace citlivých dat.** Zdrojová `statev2.sqlite` se čte jen pro čtení
  (bez kopírování celé DB a bez vytváření `-wal`/`-shm`, pokud zdroj nemá `-wal`) do soukromého
  verzovaného archivu (`0700`/`0600`) obsahujícího pouze `manifest.json`, `thread.json`
  a `attachments/*` s kontrolními součty SHA-256. Nikdy neexportuje přihlášení, párování,
  zařízení, propojení Prostředí, webhooky, plánované úlohy, workflows, integrace, outbox,
  tajemství ani nastavení; odmítá smazaná, běžící, streamující, forknutá, subagentová,
  side-chat, propojená, delegovaná, workflow, plánovaná vlákna, vlákna s `freshContext`
  hranicí, nedokončeným V1 importem nebo nepodporovanými/pending přílohami.
- **Atomický zápis, přílohy a pokračování.** `restore --dry-run` ověří archiv, projekt
  (`project_id` + kanonický `workspace_root`), globální kolize ID (`thread_id` včetně
  hrobků, `message_id`, `turn_item_id`, `event_id`, `scheduled_tasks.thread_id`,
  `workflow_steps.thread_id`) a neexistenci cílových příloh bez jakéhokoli zápisu.
  Ostrá obnova zapisuje přes `EventSinkV2.withProviderBatch` + `write` s
  `historyOrigin: "v1_import"`, `activeProviderThreadId: null`, `runId: null` a `effects: []`,
  přebírá výlučně cílová oprávnění (`runtimeMode`) a výchozí model (nikdy zdroje ani
  `projection_projects.scripts_json`), zachovává přesné `threadId`, pořadí zpráv i při
  shodných časových značkách, plný text u `textOmitted` i přílohy uživatele a asistenta
  (`image` i `file`). Další zpráva po restartu zahájí novou relaci poskytovatele přes
  přenositelný rozpočet kontextu (`docs/user/portable-handoffs.md`); nativní CLI relace
  poskytovatelů se nepřenášejí.
- **Obnova po pádu mimo SQLite.** Staging příloh a žurnál
  `<stateDir>/lazurio-history-restore/pending.json` jsou ukotvené na `event_id` události
  `thread.created` v `orchestration_events` a publikují přílohy bez přepisu přes `linkSync`.
  `t3 lazurio history recover` před restartem serveru podle přítomnosti události v DB
  rozhodne mezi dvěma větvemi: po commitu (`completed_cleanup`) ověří přítomnost,
  typ běžného souboru, velikost a SHA-256 každé cílové přílohy, cílové soubory ponechá
  beze změny a dočistí pouze staging a žurnál; před commitem (`rolled_back`) ověří
  navíc identitu hardlinku (`dev`/`ino`) každé existující cílové přílohy vůči jejímu
  staging souboru a teprve pak odstraní výhradně ověřené vlastní soubory. Při jakékoli
  nejednoznačnosti, chybějícím staging souboru před commitem, neshodě `dev`/`ino` při
  rollbacku nebo neshodě součtu selže bezpečně (`recovery_ambiguous`) a cizí soubory
  nikdy nemaže.
