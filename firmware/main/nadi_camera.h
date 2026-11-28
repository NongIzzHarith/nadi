#pragma once

/* Takes one photo with the camera module (left slot) and uploads it to the
 * Nadi server for the ranger. Blocks for a few seconds; call from a task
 * with a large stack (the reporter task). */
void nadi_camera_snap(void);
