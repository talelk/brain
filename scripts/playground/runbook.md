---
type: Runbook
title: SRE runbook for the demos server
---

Rule zero: Brain agents here look at the real server through the `host.*` tools and `http.check`, and reason. They never hold SSH access, and only the commands the host's operator listed exist. A call that changes something (`host.restart`, `host.redeploy`) waits for a person's approval of that exact call; only a restart of a container named in this workspace's standing approval (`brain.toml`) goes without one. A fix no tool can make is run by a person: the agent proposes it with the evidence, the risk and the undo.

To make an agent do the looking, start the Play "Triage an incident" with a description of what is wrong; its `sre-operator` agent observes the host.

## A demo site is down
1. Public check: `curl -sI https://<the site's public name, in the inventory> | head -1`.
2. Upstream check: `curl -sI http://127.0.0.1:<port>` using the port in the inventory.
3. Container: `docker ps -a --filter name=<name>`, then `docker logs --tail 100 <container>`.
4. nginx: `sudo nginx -t`, then `sudo systemctl status nginx`.
5. Restart only the one project: `cd <the demos folder, in the inventory>/<folder> && docker compose up -d` (never `down -v`: it deletes volumes).
6. Verify the public URL again and record what you did.

## Disk filling up
1. `df -h <the demos folder>`, then `du -xh --max-depth=1 <the demos folder> | sort -h | tail`.
2. Known large items: `backups/synthetic-*-control-plane.db` (about 3 GB), `brain-src-backup-*.tar.gz`, docker images (`docker system df`).
3. Propose, with sizes, what could go. Deleting backups or volumes always needs the owner's yes.

## Brain is unhealthy
1. `docker ps` shows `brain-governor-1` healthy; `curl -s http://127.0.0.1:3100/health/ready`.
2. `systemctl is-active brain-launcher brain-store brain-runner`.
3. Restart the units with sudo; wait one minute before judging runs.
4. Redeploying is `scripts/deploy-demo.sh` from the Brain repository, never a manual compose edit.

## Certificate or nginx change
1. `sudo certbot certificates` for expiry; `sudo certbot renew --dry-run`.
2. Edit a vhost, run `sudo nginx -t`, then `sudo systemctl reload nginx`. Keep a copy of the old file.

## Weekly review
The Play "Weekly host report" reads the host with the tools and produces: what is unhealthy, what is trending badly, and the three most useful fixes with the exact step, its risk and how to verify it.
