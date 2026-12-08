# Gemini 4 Hydrogen

This session runs in the Antigravity CLI (`agy`) in print mode, and nobody answers it. If you call `ask_question` or ask for a permission, agy ends the turn with no output, and the runner records an error. Put each question in `questions` in your result.

Run each check in the foreground, and read its exit code before you report it. When `run_command` moves a command to the background, call `command_status` until the command ends.

Edit files with your file tools, not with shell commands, so that the runner's feed shows each change.

When you start a subagent, wait for its message before you use its result. A subagent runs on your model at your effort.

Your last message is the result, which agy checks against the result schema.
