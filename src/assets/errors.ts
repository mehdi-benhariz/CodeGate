export class Refused extends Error {
  readonly statusCode: 401 | 403 | 404 | 409 | 422 | 503
  constructor(statusCode: Refused['statusCode'], message: string, options?: ErrorOptions) {
    super(message, options)
    this.statusCode = statusCode
  }
}
