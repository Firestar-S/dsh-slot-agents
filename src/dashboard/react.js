import React, { useEffect, useRef, useState } from 'react';

// The dashboard is a single classic-script bundle, so React is shared through
// this module: every view file imports these bindings instead of a second copy.
const h = React.createElement;
export { h, useEffect, useRef, useState };
