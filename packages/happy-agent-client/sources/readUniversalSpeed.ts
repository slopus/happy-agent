import { Value } from "@sinclair/typebox/value";

import {
    modelDefinitionSchema,
    routeServiceTierOptionSchema,
    serviceTierOptionSchema,
    type DaemonConfig,
    type RouteServiceTierOption,
} from "./protocol/daemon.js";
import type { HappyAgentEvent } from "./protocol/events.js";
import type { Run } from "./protocol/messages.js";
import { runSpeedSchema } from "./protocol/speed.js";

/** Remove unusable speed data from a freshly decoded config while retaining its generic menus. */
export function readConfigSpeed(config: DaemonConfig | undefined): void {
    const sharedModels = config?.models ?? {};
    for (const model of Object.values(sharedModels)) {
        for (const option of model.serviceTierOptions ?? []) {
            if (option && !Value.Check(serviceTierOptionSchema, option as unknown)) {
                delete option.speed;
                delete option.offerId;
            }
        }
    }
    const now = Date.now();
    for (const provider of Object.values(config?.providers ?? {})) {
        for (const model of provider.models ?? []) {
            if (model.serviceTierOptions === undefined) continue;
            // An empty override disables all explicit tiers on this route.
            const tiers =
                model.serviceTiers === undefined
                    ? sharedModels[model.id]?.serviceTiers
                    : model.serviceTiers;
            const effectiveTiers = Value.Check(modelDefinitionSchema.properties.serviceTiers, tiers)
                ? tiers
                : [];
            model.serviceTierOptions = model.serviceTierOptions.flatMap(
                (option): RouteServiceTierOption[] => {
                    if (!Value.Check(routeServiceTierOptionSchema, option)) return [];
                    if (
                        option.speed !== undefined &&
                        option.id !== null &&
                        !effectiveTiers.includes(option.id)
                    ) {
                        return [];
                    }
                    const validUntil = option.speed?.billing.validUntil;
                    if (validUntil === undefined || validUntil > now) return [option];
                    const { speed: _expired, ...generic } = option;
                    return [generic];
                },
            );
        }
    }
}

/** Treat an inconsistent optional summary as unavailable across history and the journal. */
export function readRunSpeed(run: Run | undefined): void {
    if (run?.speed === undefined) return;
    if (
        !Value.Check(runSpeedSchema, run.speed) ||
        (run.status === "running" && run.speed.effectiveTier !== null)
    ) {
        delete run.speed;
    }
}

export function readEventSpeed(event: HappyAgentEvent): void {
    switch (event.type) {
        case "run.started":
        case "run.finished":
            readRunSpeed(event.payload.run);
            break;
        case "run.boundary":
            readRunSpeed(event.payload.finishedRun);
            readRunSpeed(event.payload.startedRun);
            break;
    }
}
