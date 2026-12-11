This userscript will detect and either fade or totally remove photos attached to businesses on Google Maps that were uploaded by the business, itself, or by an "external" partner (e.g., DoorDash, GrubHub, etc.).

There are really only two configurables of note:

```
const EXTERNAL_PHOTO_ACTION = 'fade';
const BUSINESS_PHOTO_ACTION = 'fade';
```

You can set these to `fade` or `hide`. By default, they're set to `fade`, which sets the opacity of the fake photos to 25%. If you want them gone completely, set either of them to `hide`.
