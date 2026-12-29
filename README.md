# Verbo

**Think out loud.** Verbo is a desktop assistant you can talk to or type to. It runs a language model on your computer and can work with the files and projects you give it access to.

[How to start](#how-to-start) · [Try a conversation](#whats-next-on-my-watchlist) · [Technical index](#technical-index) · [The story behind Verbo](https://alotropico.com/writings/where-should-intelligence-reside)

> Rotate this image 90 degrees clockwise with Alo and show me the result here.

I tried this with Verbo’s own logo. You can check the answer by tilting your head. To see who did the work, open **Story**.

![Verbo’s Story view shows the media.rotate command above the orange V turned on its side.](docs/images/verbo-rotation.webp)

I wanted a small model running on my desktop to understand what I meant. Once it had worked out which way to turn the picture, [Alo](https://github.com/alotropico/alo) could do the rest. That left me wondering how much else I could leave out of the model’s hands.

## How to start

On Windows, install standalone **Node.js 24+**, **pnpm**, **[Ollama](https://ollama.com/)** and [Alo for Verbo](docs/setup.md#install-alo). With Ollama running, open PowerShell in the Verbo checkout.

> Already have a Verbo database on schema 23? Follow the [profile migration guide](docs/alo-extraction.md#migrating-a-version-23-profile) before starting Verbo.

```powershell
pnpm install
pnpm alo:verify
ollama pull qwen3.5:4b-q4_K_M
pnpm start
```

Use the Electron window. Type `/help` to see the local commands, or paste the question below to try the model. Typed chat needs no API key or microphone. Next time, just run `pnpm start`.

[Setup and troubleshooting](docs/setup.md) · [Choose another model](docs/setup.md#choose-a-model) · [Set up voice](docs/setup.md#add-voice)

## What’s next on my watchlist?

> I keep a watchlist in this order. [x] Arrival, [ ] Perfect Days, [ ] The Red Turtle. What’s the next film I haven’t watched? Just the title.

You should get **Perfect Days**. Edit the first message, mark that film as watched and send it again. You should see **The Red Turtle**. Use the branch arrows to go back to the night you hadn’t seen _Perfect Days_ yet.

Now ask the shorter question. _What’s next on my watchlist?_ This time the list is in a note, somewhere in a folder you’ve [allowed Verbo to read](docs/using-verbo.md#files-and-changes).

![The local search example connects voice input, the model, permission checks, Files and Obsidian, then Piper reads the answer aloud.](docs/images/watchlist.webp)

The shorter question gives Verbo more to do. It transcribes your voice and the model decides where to look. Alo checks access and finds the note. The model picks the first unchecked title. With [spoken replies](docs/using-verbo.md#voice) on, you hear it.

[Compare this with opening a terminal](docs/development.md#opening-a-terminal) · [Explore the interactive map](https://alotropico.com/writings/where-should-intelligence-reside#a-small-model-standing-in-the-shoulders-of-giants)

## When you know the command

To try the opening example, attach [Verbo’s icon](build/icon.png) to a chat and ask for a quarter turn clockwise. Image rotation needs [Python and Pillow](docs/using-verbo.md#rotate-an-image).

You can also skip the model entirely. Here’s the same operation from a terminal and from a program. Both ask Alo to keep `scan.jpg` and save the result as `turned.jpg`.

![Alo’s terminal and JSON examples both rotate scan.jpg by 90 degrees clockwise and report the destination turned.jpg.](docs/images/rotate.webp)

In chat, try `/search projects` to find project commands or `/capabilities` for the full list. Verbo handles slash commands locally.

[Try the rotation in a terminal](docs/using-verbo.md#rotate-an-image) · [Explore the command demo](https://alotropico.com/writings/where-should-intelligence-reside#people-agents-two-interfaces-for-a-common-toolkit)

## Where did I leave off?

If you close Verbo halfway through a file rename, the first question when you get back is simple. Did it happen? That’s why Verbo saves the steps alongside the conversation.

| When you left              | When you return                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| The reply was interrupted  | Check the interruption notice and any receipts to see which steps finished.                                     |
| A change needed permission | Review the pending operation. Restarting Verbo never grants permission.                                         |
| The answer was saved       | Pick up the conversation where you left it. You can inspect the saved result without running the command again. |

Verbo keeps conversations, branches and queued messages on your machine. Alo keeps permissions, memory and command receipts in a separate database. Web commands use the network. [Optional Grok recovery](docs/using-verbo.md#optional-grok-recovery) is off by default and can send conversation text, notes and tool results off your machine.

## Technical index

| I want to…             | Start here                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run Verbo              | [Setup](docs/setup.md) · [Local data](docs/setup.md#local-data) · [Alo and migration](docs/alo-extraction.md)                                                                              |
| Use the desktop app    | [Conversations](docs/using-verbo.md) · [Memory](docs/using-verbo.md#memory) · [Commands](docs/using-verbo.md#actions) · [Files and approvals](docs/using-verbo.md#files-and-changes)       |
| Follow a request       | [Architecture and source map](docs/development.md) · [Turn lifecycle and recovery](docs/turn-runtime.md) · [Voice and text flow](docs/development.md#how-a-turn-moves)                     |
| Configure integrations | [Voice service](voice-service/README.md) · [Web service](web-service/README.md) · [Vault entities](docs/vault-entity-creation.md)                                                          |
| Work on Verbo          | [Build and test](docs/development.md#development-and-builds) · [UI styling](docs/ui-styling.md) · [Windows releases](docs/release-runtime.md) · [Project handoff](docs/project-handoff.md) |
