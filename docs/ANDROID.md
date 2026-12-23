# pi-cast mit Android

Für die meisten Funktionen brauchst du auf Android nichts extra einzurichten. Nur für "Teilen → an den Fernseher" kommt eine App dazu.

| Was | Auf Android |
|---|---|
| YouTube casten | In der YouTube-App auf das Cast-Symbol tippen und **pi-cast** wählen. |
| Fernbedienung (Web-App) | `http://<IP-des-Pi>:8080` in Chrome öffnen, dann ⋮ → **Zum Startbildschirm hinzufügen**. |
| Spieleabend | QR-Code auf dem Fernseher mit der Kamera scannen. |
| Link aus einer App an den Fernseher schicken | Mit der App **HTTP Shortcuts**, siehe unten. |
| Musik über AirPlay | Geht nicht, Android kann kein AirPlay. |
| Apple-Home-Fernbedienung | Geht nicht. Nimm die TV-Fernbedienung oder die Web-App. |

**Nimm die IP-Adresse des Pi, nicht `picast.local`.** Viele Android-Handys finden `.local`-Namen nicht zuverlässig. Damit sich die Adresse nicht ändert, stellst du im Router ein, dass der Pi immer dieselbe IP bekommt. Beim Speedport heißt das ungefähr *Heimnetzwerk → Geräte → Gerät → immer dieselbe IP-Adresse*.

## YouTube casten

1. Handy und Pi müssen im selben WLAN sein, nicht im Gastnetz.
2. Öffne ein Video in der YouTube-App, tippe auf das Cast-Symbol oben und wähle **pi-cast**.
3. Taucht pi-cast dort nicht auf, koppelst du es einmal mit dem Code vom Fernseher. In der YouTube-App: **Einstellungen → Auf Fernseher ansehen → TV-Code eingeben**. Den Code zeigt der Startbildschirm des Fernsehers, und er steht auch in der Web-App unter *Einstellungen → Kopplung*.

## "An pi-cast senden" im Teilen-Menü (HTTP Shortcuts)

So wird pi-cast ein Ziel im Teilen-Menü von YouTube, Twitch, Chrome und anderen Apps. Das Einrichten dauert etwa 5 Minuten und ist nur einmal nötig.

Die Bezeichnungen unten sind die englischen der App. Auf Deutsch heißen sie ähnlich, und je nach Version können sie leicht abweichen.

### 1. App installieren

Installiere **HTTP Shortcuts** von Waboodoo aus dem Play Store oder von F-Droid. Die App ist kostenlos, quelloffen und ohne Werbung.

### 2. Variable für den geteilten Text anlegen

1. Öffne in der App das Menü ⋮ → **Global Variables** → **+**.
2. Wähle als Typ **Static Variable**.
3. Name: `geteilt`.
4. Setze unter den erweiterten Einstellungen einen Haken bei **Allow Receiving Value from Share Dialog**.
5. Wähle beim Auswahlfeld darunter, welcher Teil übernommen wird, **nur den Text**. Den Titel brauchst du nicht.
6. Speichern.

### 3. Shortcut anlegen

1. Zurück auf dem Hauptbildschirm: **+** → **Regular Shortcut** (normaler HTTP-Shortcut).
2. Name: `An pi-cast senden`. Als Symbol passt z. B. ein Fernseher.
3. Unter **Basic Request Settings**:
   - Method: **POST**
   - URL: `http://<IP-des-Pi>:8080/api/play`, zum Beispiel `http://192.168.2.160:8080/api/play`
4. Unter **Request Body / Parameters**:
   - Request Body Type: **Form parameters (x-www-form-urlencoded)**
   - Füge einen Parameter hinzu. Key: `text`. Value: Tippe auf **{ }** und wähle die Variable `geteilt`. Sie erscheint lila.
5. Unter **Response Handling**:
   - On Success: **Show a custom message**, z. B. `Läuft auf dem Fernseher`. Display Type: **Toast Popup**.
   - On Failure: **Show the response**, Display Type **Toast Popup**. So siehst du, was schiefging.
6. Unter **Trigger & Execution Settings**: Setze den Haken für **Direct Share**, wenn es ihn gibt (ab Android 11). Dann erscheint der Shortcut direkt in der oberen Reihe des Teilen-Menüs.
7. Speichern.

### 4. Benutzen

In YouTube, Twitch oder Chrome: **Teilen** → **HTTP Shortcuts** (oder direkt **An pi-cast senden**). Nach ein paar Sekunden läuft das Video auf dem Fernseher.

Den geteilten Text musst du nicht aufräumen. Twitch schickt zum Beispiel "Schau dir XY auf Twitch an! https://…", und pi-cast sucht den Link selbst heraus.

### Wenn es nicht klappt

- **"No link found":** Im geteilten Text war kein Link. Prüfe, ob beim Parameter wirklich die Variable `geteilt` eingesetzt ist und kein fester Text.
- **Zeitüberschreitung oder "Verbindung fehlgeschlagen":** Prüfe die IP-Adresse, und ob das Handy im selben WLAN ist (nicht im Gastnetz). Teste im Browser des Handys `http://<IP-des-Pi>:8080`: Dort muss die Web-App aufgehen.
- **Der Shortcut fehlt im Teilen-Menü:** In der Variable fehlt der Haken bei *Allow Receiving Value from Share Dialog*. Oder du wählst im Teilen-Menü erst **HTTP Shortcuts** und dann den Shortcut.

## Ohne App: über das Smart-Home-Dashboard

Das Dashboard auf dem Pi (Port 80) hat eine Karte **Fernseher** mit Pause, Stopp und einem Feld **Link abspielen**. Link reinkopieren, **Abspielen** tippen, fertig. Das ist praktisch, wenn HTTP Shortcuts gerade nicht installiert ist.
