# Pictures for pull requests

The pictures the render bot posts on pull requests, from `scripts/pr-bot.mjs`. Nothing here is built or merged. Each picture is a commit of its own, of at most 5 MB. Once a picture is older than 30 days, or all of them together would go over 500 MB, the branch is rebuilt as one commit without the oldest, so those are gone from the comments that showed them.
