'use strict';

// Load both same-origin scripts in order before the host boot document finishes parsing.
document.write('<script src="/recall-policy.js"></script><script src="/main.js"></script>');
