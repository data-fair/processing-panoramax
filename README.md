# processing-panoramax

Data Fair processing that synchronizes the geolocated photos of an editable (REST) dataset to a [Panoramax](https://panoramax.fr/) instance.

- Lines of the source dataset whose attachment column carries the `http://schema.org/DigitalDocument` concept are sent as Panoramax photos, with their position (geometry or latitude/longitude columns) and optionally their capture date.
- A tracking dataset is created on the first run: one line per photo (source line id, attachment reference, Panoramax id and collection, status, error). Only a tracking dataset created by this processing for the same source dataset is accepted in update mode.
- Changed photos are replaced, photos whose line was deleted are deleted from Panoramax. A run that would delete more than half of the published photos fails unless the "Allow mass deletions" option is enabled.
- Runs can be repeated or interrupted: Panoramax ids are derived deterministically from the line and the attachment version, a photo Panoramax already holds is adopted once it confirms the picture belongs to the token's account, and the tracking dataset is written even when a run stops or fails midway.

## Development

```sh
npm install
npm run build-types
npm run lint
npm test
```

Tests run without any external instance: data-fair and Panoramax calls are mocked with `nock`, following the real Panoramax responses (synchronous 409 on a picture id conflict or an already uploaded file).
