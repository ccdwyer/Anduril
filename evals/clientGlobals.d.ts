// Client-runtime code these evals import reads the page's location, which Node lacks.
declare var location: { readonly protocol: string } | undefined;
