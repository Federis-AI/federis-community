/** The model a catalog write names is not in the catalog. */
export class ModelNotFoundError extends Error {
  constructor(modelId: string) {
    super(`Model ${modelId} is not in the catalog.`);
    this.name = "ModelNotFoundError";
  }
}

/** A catalog change refused by a check on the model's current record; statusCode and body are the HTTP answer. */
export class CatalogChangeRefused extends Error {
  constructor(
    readonly statusCode: 400 | 409,
    readonly body: { error: string; message?: string }
  ) {
    super(body.message ?? body.error);
    this.name = "CatalogChangeRefused";
  }
}
