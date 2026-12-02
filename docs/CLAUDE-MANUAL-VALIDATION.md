# Manual validation of the Claude provider

The automated suite uses mocked Anthropic responses. It does not prove that a
real conversation works with your account. This procedure does. It makes real
API calls, which are billed to your Anthropic account, and it prepares one
metadata preview that you reject.

Use a scene you do not mind previewing a change for. Nothing below approves a
change.

## Before you start

1. Stash AI 0.13.1 is installed and the companion is running (`Start.ps1`).
2. The browser is paired (`Pair.ps1`).
3. You have an Anthropic API key with available credit.

## 1. Credential and connection

1. Run `windows\Configure-Claude.ps1` and paste the key at the hidden prompt.
   Expected: `Stored the Claude API key (encrypted for this Windows account).`
2. Run `windows\Configure-Claude.ps1 -Status`.
   Expected: `A Claude API key is stored.`
3. In Stash AI open **Advanced View** and choose **Refresh models**.
   Expected: `Claude: Connected`, and the **Claude model** list shows the models
   your account can use.
4. If it shows `API key rejected`, the key is wrong or revoked. If it shows
   `Unavailable`, the API could not be reached.

## 2. A plain streamed answer

1. Start a new chat. The line above the composer should read
   `This conversation uses Claude · <model id>`.
2. Send: `Reply with one short sentence and do not use any tools.`
   Expected: text appears progressively and the status returns to completed.

## 3. Tool use over several cycles

1. Send: `Find five scenes that have no Franchise and show them to me.`
   Expected: activity shows `Searching Stash`, an answer arrives, and scene
   cards appear under the final answer.
2. Send: `Review the first scene's metadata.`
   Expected: a review result for that exact scene.

## 4. Approval boundary

1. Send: `Prepare a preview that sets the title of scene <id> to "validation test".`
   Expected: a **Change preview** card with status `pending`. Nothing is written.
2. Choose **Reject**. Expected: status `rejected`, scene unchanged in Stash.
3. Send: `Did that change get applied?`
   Expected: Claude reads the status and says it was rejected, not applied.

## 5. Cancellation

1. Send a request that needs several searches, then choose **Cancel request**.
   Expected: the request is shown as interrupted, and the next message works.

## 6. Persistence

1. Run `Stop.ps1`, then `Start.ps1`, and choose **Retry connection**.
2. Open the same conversation. Expected: the full history, with its scene cards.
3. Send a follow-up that depends on the earlier answers.
   Expected: Claude answers with that context.

## 7. Codex is untouched

1. Open an existing Codex conversation. Expected: its history loads and it
   still says it uses Codex.
2. In Advanced View set **New conversations use** to Codex, start a chat, then
   set it back.

## 8. Failure reporting

1. Run `Configure-Claude.ps1 -Remove`, then **Refresh models**.
   Expected: `Claude: API key not configured` and setup guidance. A new chat
   is refused with that message; it does not silently become a Codex chat.
2. Run `Configure-Claude.ps1` again to restore the key.

## What to record

- The companion version and the Claude model ID used.
- Which numbered steps passed.
- For any failure: the message shown in Stash AI and the last lines of
  `%LOCALAPPDATA%\StashAICommandCenter\service-error.log`. Do not share the
  credential file.
