# Trio

Claude, GPT and Gemini in one Windows app. Ask one of them or all three, let them split a job, or give them a goal and watch them build it, test it and review each other's work.

Each agent runs on your own account and your own plan, through its maker's official program.

**[See it work and try what it built](https://memoriesrohit.github.io/trio/)**, or **[download TrioSetup.exe](https://github.com/memoriesrohit/trio/releases/latest/download/TrioSetup.exe)** (64-bit Windows 11)

![Trio after reaching a goal: the finished habit tracker runs beside the chat](docs/trio.png)

## Install

1. [Download](https://github.com/memoriesrohit/trio/releases/latest/download/TrioSetup.exe) and open `TrioSetup.exe`. Windows may say "Windows protected your PC", because Trio isn't signed by a registered company. If you trust this project, choose **More info**, then **Run anyway**.
2. Press **Install**. It needs no admin rights, and Trio opens when it's done.
3. Trio shows which agents are missing. For each one you want, press **Install**, then **Sign in**. Sign-in happens in your browser, and Trio never sees your password. One agent is enough to start.

What each agent needs:

| Agent | Account |
|---|---|
| Claude | A paid plan that includes Claude Code, such as Pro. The free plan doesn't |
| GPT | Any ChatGPT plan. Free works too, with a smaller limit |
| Gemini | A personal Google account. Free works too, with a weekly limit |

Without Claude everything still works: GPT leads **Split** and **Goal** instead, or Gemini if GPT can't. A goal uses a lot, so a free limit may run out before it's done. **Keep going** carries on when the limit is back.

Made for 64-bit Windows 11. Windows 10 should work too, but that has not been tried yet.

## Use it

Choose who answers, next to the message box:

- **One:** the agent you pick. Or write `@gemini` or `@gpt` in your message.
- **All 3:** three answers side by side.
- **Split:** one agent divides the work, the team does the parts, and the first one combines them.
- **Goal:** say what you want built. You approve the commands once. Then one agent builds, Trio runs and tests the app, and the others review it, until it works.

Good to know:

- **Models:** on **Auto**, Trio picks a quick model for simple questions and the strongest for hard work. Press **Auto** next to the message box to choose a model yourself.
- **Limits:** **Agents** at the bottom left shows how much of each plan is left.
- **Closing:** the X hides Trio near the clock, so long jobs go on. Right-click its icon there and choose **Quit** to close it. **Ctrl+Shift+Space** shows or hides it.
- **Building:** set a project folder at the top. In Goal mode, Trio makes one in `Trio Projects` in your user folder if you didn't.

## Limits and terms

Trio is an independent project. It isn't made, supported or endorsed by Anthropic, OpenAI or Google. It starts their official, unmodified programs on your PC; you sign in to each one yourself, with your own plan, and Trio never sees or stores a password or login token. Their terms and your plan's limits apply to what you do with them. Don't share one account between several people.

## Your files and privacy

- Chats are stored only on your PC, in `%LOCALAPPDATA%\Programs\Trio\data`. What you write goes to the agents you ask, and nowhere else.
- In a project folder, Claude and Gemini change files without asking, and so does GPT when it builds a goal. A command needs your OK the first time; after that, the same command runs without asking in that chat.
- Claude's and GPT's changes stay inside the project folder. Gemini's program has no such fence, so keep a backup of anything important.
- Voice typing uses Windows' own, which sends the sound to Microsoft.
- Trio asks GitHub for its newest version number when it opens, and at most every 6 hours after that. Nothing from your chats or accounts goes with it.

## Update or remove

- **Update:** when a newer version is out, **Update to …** appears at the bottom left. Click it, open the downloaded `TrioSetup.exe` and press **Update**. Your chats stay. Version 1.0.0 doesn't have this notice yet: [download the newest one](https://github.com/memoriesrohit/trio/releases/latest/download/TrioSetup.exe) yourself.
- **Remove:** Windows Settings > Apps > Trio. Your chats are kept in the folder above until you delete it.

## For developers

No dependencies: Node.js 22 or newer, plain JavaScript, and a small C# window built with the compiler that ships with Windows.

```powershell
npm start                    # the server, at http://127.0.0.1:4317
npm test                     # every mode, with stand-in agents: no account or tokens needed
.\app\build.ps1              # app\Trio.exe, the window
.\install.ps1                # Desktop and Start menu shortcuts to it
.\app\build-setup.ps1        # dist\TrioSetup.exe
```

| File | What it does |
|---|---|
| `server.js` | Runs the agents, chats, Goal mode and the Run panel |
| `lib.js` | Prompts, and readers for each program's output |
| `public/index.html` | The whole interface |
| `app/Trio.cs`, `app/Setup.cs` | The window, the installer and the uninstaller |
| `fake-agents.js` | Plays all three agents in the tests |

Trio listens only on this PC, and its page and every request need a key that changes at each start. Don't expose the port to a network: whoever reaches it can run commands on your PC.

## Licence

Trio's own code is under the [MIT licence](LICENSE): use it, change it and share it, as long as the copyright notice stays with it.

It comes with other people's work under their own licences, which are in the `app` folder: Microsoft Edge WebView2, [Lucide](https://lucide.dev) icons and, inside `TrioSetup.exe`, Node.js. The web page in `docs` uses the Geist font, under the [SIL Open Font License](docs/geist-LICENSE.txt).
