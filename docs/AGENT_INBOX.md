# Agent Inbox — Guía de Instalación y Uso

**Agent Inbox** es un sistema nativo de macOS, ultra liviano y sin dependencias externas adicionales, para que tus agentes de IA (**Cursor**, **Antigravity / AGY**, **Claude Code**, **Claude Desktop**, **GitHub Copilot CLI** o bots de **Orca**) te envíen mensajes categorizados, disparen alarmas cuando necesiten tu atención y reciban tus respuestas en tiempo real.

---

## Arquitectura

Consta de tres piezas desacopladas (sin modificar la UI web existente de Jira/Bitbucket/Reports):

```text
[Agentes: Cursor / AGY / Claude / Copilot / Orca]
                     │ (stdio MCP)
                     ▼
          tool-inbox (src/inboxMcpServer.js)
                     │ (HTTP local + long-polling)
                     ▼
     Daemon Agent Inbox (127.0.0.1:3199, node:http)
       ├── Persistencia: ~/.local-mcp-tools/inbox-store.json
       ├── Scheduler de alarmas cada 2 minutos (need_attention)
       ├── Audio nativo macOS (say + afplay, voz femenina en español)
       └── Stream SSE (/events)
                     │
                     ▼
     AgentInbox.app (Menu Bar nativo macOS, SwiftUI, ~760 KB)
```

- **Auto-arranque transparente:** tanto `tool-inbox` como `AgentInbox.app` levantan automáticamente `src/inboxDaemon.js` en segundo plano si todavía no está corriendo en `127.0.0.1:3199`.
- **Serialización de audio:** usa el lock atómico entre procesos de `src/voiceService.js` para que nunca se superpongan dos voces o alarmas al mismo tiempo.

---

## Requisitos

- **macOS 13+** (Ventura o superior)
- **Node.js 18+**
- **Xcode Command Line Tools** (`swiftc`) para compilar la app nativa:
  ```bash
  xcode-select --install
  ```
  *(Si ya tienes `swiftc --version` disponible, no necesitas instalar nada más.)*

---

## Instalación Paso a Paso

### 1. Instalar dependencias del repositorio
Desde la raíz del proyecto (`local-mcp-tools`):
```bash
npm install
```

### 2. Compilar la app nativa de macOS (`AgentInbox.app`)
```bash
npm run inbox:build-app
```
Esto compila `macos/AgentInbox/main.swift` con `swiftc` (solo frameworks nativos `Cocoa` y `SwiftUI`, ~760 KB) y genera el bundle en:
```text
dist/AgentInbox.app
```
> El script embebe automáticamente en `Info.plist` las rutas absolutas a tu binario `node` y a `src/inboxDaemon.js`, para que la app pueda levantar el daemon aunque se abra desde Finder o Spotlight.

### 3. Abrir `AgentInbox.app`
```bash
npm run inbox:open
```
Verás aparecer el ícono de bandeja en la **Barra de Menú superior de macOS** (es una app de tipo `LSUIElement`, no ocupa espacio en el Dock).

*(Opcional)* **Arrancar automáticamente al iniciar sesión en macOS:**
1. Abre **Ajustes del Sistema → General → Ítems de inicio de sesión y extensiones**.
2. En **Abrir al iniciar sesión**, haz clic en **`+`** y selecciona `dist/AgentInbox.app` (o cópiala antes a `/Applications/AgentInbox.app`).

### 4. Instalar el servidor MCP `tool-inbox` en tus agentes
Instala `tool-inbox` en **Cursor**, **Antigravity (AGY)**, **GitHub Copilot CLI**, **Claude Code** y **Claude Desktop** de una sola vez:
```bash
npm run mcp:install:inbox
```

O selecciona solo los clientes que prefieras:
```bash
# Vista previa sin modificar archivos
node scripts/install-mcp.js --all --server inbox --dry-run

# Solo Cursor, Antigravity y Claude (Code + Desktop)
node scripts/install-mcp.js --cursor --agy --claude --server inbox

# Solo un cliente específico
node scripts/install-mcp.js --cursor --server inbox
node scripts/install-mcp.js --agy --server inbox
node scripts/install-mcp.js --claude --server inbox
node scripts/install-mcp.js --copilot --server inbox
```

Después de instalar, **reinicia o recarga los servidores MCP** en Cursor / Antigravity / Claude / Copilot para que reconozcan `tool-inbox`.

### 5. (Opcional) Verificar la instalación de la skill `agent-inbox`
Si usas skills compartidas en `~/.agents/skills/agent-inbox/SKILL.md`, los agentes y bots (como `Order-Issues`) aprenderán automáticamente cuándo usar cada categoría y cómo evitar notificaciones duplicadas.

---

## Categorías y Comportamiento de Alarmas

| Categoría | Uso recomendado | Comportamiento de alertas |
| :--- | :--- | :--- |
| **`work_in_progress`** | Tareas en curso / progreso en segundo plano | **Silencioso.** Solo aparece en la app y en el contador discreto del Menu Bar. |
| **`need_attention`** | Bloqueos, aprobaciones, decisiones o tickets urgentes que requieren tu acción | **Primera alerta:** sonido de alarma (`Sosumi` ×2) + **voz femenina en español** (`Paulina`) + banner de notificación macOS.<br>**Cada 2 minutos:** **solo sonido de alarma** + banner mientras siga abierto y sin silenciar.<br>**Al responder, silenciar o resolver:** la alarma se detiene automáticamente. |
| **`chat_communication`** | Mensajes informativos o conversación normal | Sonido sutil (`Pop`) + banner de notificación macOS, **sin** alarma repetitiva. |

---

## Cómo Usar la App Nativa (`AgentInbox.app`)

### Ícono en la Barra de Menú
- **Bandeja gris/normal (`tray`):** sin mensajes abiertos.
- **Bandeja con contador (`tray.full.fill N`):** hay mensajes abiertos (`work_in_progress` o `chat_communication`), sin alarmas activas.
- **Campana roja con contador (`bell.badge.fill N`):** hay uno o más mensajes `need_attention` con **alarma activa cada 2 minutos**.
- **Burbuja naranja (`exclamationmark.bubble.fill N`):** hay mensajes `need_attention` abiertos pero silenciados.

### Acciones dentro del Popover
1. **Filtrar por categoría:** pestañas `Todos`, `Atención`, `En curso`, `Chat` y casilla `Resueltos` para ver historial cerrado.
2. **Silenciar todas las alarmas:** botón rojo **`Silenciar (N)`** en la cabecera cuando haya alarmas activas (detiene de inmediato cualquier audio sonando y silencia los recordatorios de cada 2 min).
3. **Leer y responder:** selecciona un hilo a la izquierda, revisa el detalle/conversación a la derecha, escribe tu respuesta y presiona **`Enter`** (o clic en **Enviar**).
   - Al responder un mensaje `need_attention`, su alarma se silencia automáticamente y cualquier agente esperando en `wait_for_reply` recibe tu respuesta al instante.
   - Puedes marcar *"Marcar como resuelto al enviar"* para cerrar el hilo en el mismo paso.
4. **Acciones por hilo:** silenciar/reactivar alarma (`🔔`), marcar como resuelto/reabrir (`✓`) o eliminar (`🗑`).
5. **Ventana independiente:** haz clic en el ícono de ventana (`macwindow.badge.plus`) en la cabecera para abrir **Agent Inbox** como una ventana redimensionable que puedes dejar fija en un monitor.

---

## Herramientas MCP (`tool-inbox`)

Cuando un agente se conecta a `tool-inbox`, dispone de 6 herramientas:

| Tool | Descripción |
| :--- | :--- |
| `inbox_send_message` | Crea un mensaje nuevo (`agent`, `category`, `title`, `body?`, `project?`, `wait_for_reply?`, `timeout_seconds?`). |
| `inbox_update_message` | Actualiza categoría, estado (`open`/`resolved`), título, cuerpo o `muted` de un hilo existente. |
| `inbox_reply_message` | Publica un mensaje de seguimiento del agente en un hilo existente (puede reactivar `need_attention` y/o esperar respuesta). |
| `inbox_wait_for_reply` | Espera (*long-polling*) la respuesta del usuario en un hilo ya creado. |
| `inbox_list_messages` | Lista mensajes/hilos (filtrable por `category`, `status`, `agent`). |
| `inbox_get_message` | Devuelve el detalle completo de un hilo con todas las respuestas. |

### Ejemplos de uso desde un Agente

**1. Avisar progreso silencioso (`work_in_progress`) y escalar si se bloquea:**
```json
// Paso 1: iniciar tarea silenciosa
{
  "tool": "inbox_send_message",
  "arguments": {
    "agent": "Order-Issues",
    "project": "order-issues",
    "category": "work_in_progress",
    "title": "Revisando tickets abiertos de órdenes",
    "body": "Auditando estados en HDA y CommerceTools."
  }
}

// Paso 2: si un ticket necesita aprobación, escalar el hilo a need_attention
{
  "tool": "inbox_update_message",
  "arguments": {
    "message_id": "msg_...",
    "category": "need_attention",
    "title": "A5277102L necesita atención: listo para ticket FMS",
    "body": "China confirmó la extensión del material. ¿Apruebas abrir el ticket a FMS?"
  }
}
```

**2. Pedir una decisión urgente y esperar tu respuesta en el mismo turno:**
```json
{
  "tool": "inbox_send_message",
  "arguments": {
    "agent": "Cursor",
    "project": "backend",
    "category": "need_attention",
    "title": "¿Ejecutar migración en staging?",
    "body": "Todos los tests pasaron. Responde sí o no desde Agent Inbox.",
    "wait_for_reply": true,
    "timeout_seconds": 300
  }
}
```

**3. Evitar duplicados antes de crear otra alerta:**
Llamar primero a `inbox_list_messages({ status: "open", agent: "Order-Issues" })`; si ya existe un hilo abierto para el mismo ticket/asunto, usar `inbox_update_message` o `inbox_reply_message` en vez de crear otro.

---

## Configuración Opcional (`.env` o variables de entorno)

```env
# Puerto del daemon local de Agent Inbox (default: 3199)
INBOX_PORT=3199

# Intervalo de repetición de alarma en ms para need_attention (default: 120000 = 2 minutos)
INBOX_ALARM_INTERVAL_MS=120000

# Sonido nativo de macOS (/System/Library/Sounds/*.aiff) para alarmas need_attention (default: Sosumi)
INBOX_ALARM_SOUND=Sosumi

# Sonido sutil para chat_communication (default: Pop)
INBOX_CHAT_SOUND=Pop

# Ruta del archivo de persistencia JSON (default: ~/.local-mcp-tools/inbox-store.json)
INBOX_STORE_PATH=/Users/tu-usuario/.local-mcp-tools/inbox-store.json

# Voz femenina en español por defecto para say (default: Paulina)
VOICE_DEFAULT_VOICE=Paulina
```

> **Tip de calidad de voz en macOS:** Si quieres una voz aún más natural sin dependencias externas, abre **Ajustes del Sistema → Accesibilidad → Contenido leído → Voces del sistema → Español** y descarga **Paulina (Mejorada / Premium)** o **Mónica (Mejorada / Premium)**. `src/voiceService.js` prioriza automáticamente las versiones `Premium` y `Enhanced` apenas estén instaladas.

---

## Pruebas Rápidas y API Local (Debug)

Puedes probar o inspeccionar el daemon directamente con `curl`:

```bash
# Verificar estado del daemon
curl -s http://127.0.0.1:3199/health | jq

# Enviar un mensaje de prueba need_attention (dispara alarma + voz en español)
curl -s -X POST http://127.0.0.1:3199/api/messages \
  -H "Content-Type: application/json" \
  -d '{
    "agent": "Test",
    "project": "demo",
    "category": "need_attention",
    "title": "Prueba de alarma",
    "body": "Respóndeme desde Agent Inbox para silenciar la alarma."
  }' | jq

# Listar mensajes
curl -s http://127.0.0.1:3199/api/messages | jq

# Silenciar todas las alarmas activas
curl -s -X POST http://127.0.0.1:3199/api/silence-all | jq
```

### Ejecutar tests automatizados
```bash
node --test test/inboxMcp.test.js test/voiceMcp.test.js
```

---

## Troubleshooting

- **El ícono en el Menu Bar muestra punto rojo ("Daemon desconectado"):**
  - Comprueba si el daemon está corriendo:
    ```bash
    pgrep -fl "inboxDaemon|AgentInbox"
    ```
  - Si lo cambiaste de código, reinícialo y vuelve a abrir la app:
    ```bash
    pkill -f "src/inboxDaemon.js" || true
    npm run inbox:daemon &
    ```
- **Un agente no ve las herramientas `inbox_*`:**
  - Verifica que `tool-inbox` figure en la configuración del cliente (`~/.cursor/mcp.json`, `~/.gemini/config/mcp_config.json`, `~/.claude.json`, `claude_desktop_config.json` o `~/.copilot/mcp-config.json`) y **reinicia/recarga los MCP servers** en esa aplicación.
- **No suenan las alarmas o la voz:**
  - Comprueba que el volumen del sistema no esté en silencio y prueba manualmente:
    ```bash
    afplay /System/Library/Sounds/Sosumi.aiff
    say -v "Paulina (Spanish (Mexico))" "Prueba de voz en español"
    ```
- **Recompilar tras editar `macos/AgentInbox/main.swift`:**
  ```bash
  pkill -x AgentInbox || true
  npm run inbox:build-app && npm run inbox:open
  ```
