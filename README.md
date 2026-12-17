# Figma Bridge

Connect a coding agent to a Figma or FigJam file. Your agent can inspect the selection, read variables, capture a frame or build editable layers from a web page.

[Download Figma Bridge](https://github.com/ryanallen/figma-bridge/archive/refs/heads/main.zip)

## Pair Figma

1. Install [Node.js](https://nodejs.org/) 22 or newer and Figma Desktop. Unzip the bridge into a folder you plan to keep.
2. Open a terminal in the folder containing `package.json`. Run `npm ci`, then `npm run pair`. Keep the token private. Only paste it into the plugin.
3. Open a practice file in Figma Desktop. Under **Plugins → Development → Import plugin from manifest**, select `plugin/manifest.json` from this folder.
4. Run **Plugins → Development → Figma Bridge**. Paste the token and select **Pair**. Check the file and page names in the window. Keep it open while you work.
5. Run `npm run status` to check the connection. The plugin remembers the token on this computer.

## Connect an agent

On macOS, **Setup Figma Bridge** installs the dependencies, configures Codex and Claude Code, and starts the local service at login. For manual setup, run the command for your agent from the same folder. Use the absolute path to the server so it works from any project.

| Agent | Command |
|---|---|
| Codex | `codex mcp add figma-bridge -- node "/full/path/to/src/mcp/server.js"` |
| Claude Code | `claude mcp add --scope user figma-bridge -- node "/full/path/to/src/mcp/server.js"` |

For another MCP client, choose a local stdio server. Set the command to `node` and the first argument to the absolute path of `src/mcp/server.js`.

Start a fresh chat. Select a component in Figma and try this prompt.

> Use figma_status to check the file and page. Read my selection and its variable bindings. Show me the selected frame and list the colors that change between light and dark modes. Leave the file untouched.

## Control access

The bridge follows the active Figma file. Check the file name before making changes, especially when several files are open. The plugin can run code and edit the file. Connect only agents you trust. Web imports can load images from external sites. The agent receives any design data you ask it to read.

Close the plugin to disconnect that file. To stop the local service, run `node src/core/index.js daemon stop`. The service listens on `127.0.0.1:3457`. A status check or a new agent request starts it again.

If pairing stalls, run `npm run pair` in the bridge folder and paste the current token. If the agent cannot find the bridge, check the absolute path and restart the agent.
