---
description: Run the Tiny loop (plan, spec, implement, review, ship, retro) in the background
---
Start the Tiny loop with the bash tool, from the project root. Pass the goal below as one safely quoted argument:

tiny run --detach "<goal>"

If the goal starts with options such as `--change <name>` or `--chain`, pass them before the goal, unquoted.

Then report the run id and stop. Do not do the work yourself.

Goal: $ARGUMENTS
