import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Layer } from "effect";

/** The platform services every converted file asks for. */
export const PlatformServicesLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

/** The platform services merged with the file's own layer. */
export const MergePlatformLayer = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Layer.mergeAll(layer, PlatformServicesLayer);
