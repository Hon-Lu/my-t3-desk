# My T3 Desk

A personal [T3 Code](https://github.com/pingdotgg/t3code) workspace for Claude and Codex.

The custom frontend keeps the light and dark themes, inline attachments, HTML preview colors, usage limits and context in the composer, the right-side tab close button and the quit confirmation. T3 owns the sidebar, native skill menu and panel surfaces.

## Windows setup

1. Open T3 Code Desktop once and install [Node.js](https://nodejs.org/) 22.13 or later.
2. Clone this repo and run `npm run build` from its root.
3. In T3 Code, press `Alt`, choose **View → Use Custom Frontend…**, select `dist`, then click **Trust and Use**.

Rebuild after updating T3 Code. Run `npm test` to check the composer and settings. With Desktop installed, the suite also builds an isolated copy and checks the shipped ChatView. On other machines, set `MY_T3_TEST_CLIENT` to an unpacked T3 web client to run that check.
