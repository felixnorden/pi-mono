import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Layer } from "effect";

/** The platform services every converted file asks for. */
export const platformLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

/** The platform services merged with the file's own layer. */
export const layerKit = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Layer.mergeAll(layer, platformLayer);
