import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import {
    modelDefinitionSchema,
    routeServiceTierOptionSchema,
    type DaemonConfig,
    type RouteServiceTierOption,
} from "./protocol/daemon.js";
import type { HappyAgentEvent } from "./protocol/events.js";
import type { Run } from "./protocol/messages.js";
import { runSpeedSchema } from "./protocol/speed.js";

const catalogEntrySchema = Type.Object({});
const catalogListSchema = Type.Array(Type.Unknown());

/** Remove unusable speed data from a freshly decoded config while retaining its generic menus. */
export function readConfigSpeed(config: DaemonConfig | undefined): void {
    const sharedModels = config?.models ?? {};
    for (const model of Object.values(sharedModels)) {
        if (!Value.Check(catalogEntrySchema, model)) continue;
        if (!Value.Check(catalogListSchema, model.serviceTierOptions)) {
            delete model.serviceTierOptions;
            continue;
        }
        model.serviceTierOptions = model.serviceTierOptions.filter((option) =>
            Value.Check(modelDefinitionSchema.properties.serviceTierOptions.items, option),
        );
    }
    const now = Date.now();
    for (const provider of Object.values(config?.providers ?? {})) {
        if (
            !Value.Check(catalogEntrySchema, provider) ||
            !Value.Check(catalogListSchema, provider.models)
        )
            continue;
        for (const model of provider.models) {
            if (!Value.Check(catalogEntrySchema, model)) continue;
            if (!Value.Check(catalogListSchema, model.serviceTierOptions)) {
                delete model.serviceTierOptions;
                continue;
            }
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
