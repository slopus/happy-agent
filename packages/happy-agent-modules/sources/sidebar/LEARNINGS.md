# Sidebar: learnings

## Cluster's sidebar, kept apart from every other order

Steve asked for local mode to match Happy Cluster: each kind of thing keeps its own order, and
separately there is a sidebar the person arranges, with every kind of pin. So the layout is its own
module with its own tables. Arranging it never writes a bot's, task's, or Surface's order key, and
reordering those never moves anything here. The client already had Cluster's sidebar, so the model,
routes, and refusals are Cluster's rather than a local variant.

An earlier sidebar document that agents edited was removed by product decision. This is not that:
agents have no tools for it and never see it.

## A Surface's event does not say who left

`surface.updated` carries the members after the change only. Leaving a vault must take it out of the
sidebar, while a vault the person only visited must stay, and both look the same in the event. The
module therefore remembers which vaults each reader was a member of and compares.

## Two rows may share an order key

An entry passed over while a folder holds its item keeps its key. When it comes back, another row may
have taken that key. Placing something between two such rows first gives the whole group fresh keys,
instead of failing.
