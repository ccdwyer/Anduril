// Metro inlines EXPO_PUBLIC_ values only in code it compiles as `process.env.NAME`, and has no
// build-time defines, so this hands the packages the define the other builds compile in.
Object.assign(globalThis, {
  __T3CODE_BUILD_REPOSITORY__: process.env.EXPO_PUBLIC_APP_REPOSITORY ?? "",
});
