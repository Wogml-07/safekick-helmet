// =====================================================
//  가상 헬멧: 카메라에서 얼굴을 찾아 그 위에 헬멧을 그려요 (사진 앱 필터처럼)
//  얼굴 찾기는 MediaPipe로, 이 기기의 브라우저 안에서만 해요.
// =====================================================

const FACE_LIB_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";
const FACE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

const FACE_KEEP_MS = 300;    // 얼굴을 잠깐 놓쳐도 이 시간 동안은 마지막 위치를 써요 (깜빡임 방지)
const FACE_CPU_MS = 1500;    // 이 시간 동안 얼굴을 못 찾으면 CPU로 바꿔서 찾아요
const FACE_GUIDE_MS = 5000;  // 이 시간 동안 못 찾으면 얼굴 대신 가운데 원에 헬멧을 씌워요
const HELMET_DROP_MS = 400;  // 헬멧이 위에서 내려와 씌워지는 시간

let faceTracker = null;
let faceTrackerPromise = null;
let lastFaceTime = 0;        // 얼굴 찾기에 넘긴 마지막 시각 (항상 커져야 해요)
let lastPose = null;         // 마지막으로 찾은 얼굴 위치
let lastPoseTime = 0;
let helmetOnTime = null;     // 헬멧이 얼굴에 처음 씌워진 시각
let searchStart = null;      // 얼굴을 찾기 시작한 시각
let faceFound = false;       // 헬멧을 쓴 뒤로 얼굴을 한 번이라도 찾았는지
let helmetGuided = false;    // 얼굴 대신 가운데 원에 씌운 상태인지
let triedCpu = false;        // CPU로 바꿔 봤는지

// 가운데 원에 얼굴을 맞췄다고 보고 씌우는 위치
const GUIDE_POSE = { x: 0.5, y: 0.28, width: 0.36, chin: 1.3, sideX: 1, sideY: 0, turn: 0 };

// 얼굴 찾기 준비 — 한 번만 불러와요
function loadFaceTracker() {
  if (faceTrackerPromise) return faceTrackerPromise;
  faceTrackerPromise = (async () => {
    // 그래픽 카드(GPU)를 쓸 수 없는 기기에서는 CPU로 해요
    try {
      faceTracker = await createFaceTracker("GPU");
    } catch (error) {
      faceTracker = await createFaceTracker("CPU");
      triedCpu = true;
    }

    // 예열: 첫 얼굴 찾기는 오래 걸려서, 빈 그림으로 미리 한 번 해 둬요
    const blank = document.createElement("canvas");
    blank.width = blank.height = 320;
    blank.getContext("2d").fillRect(0, 0, 320, 320);
    findFacePose(blank);
  })();
  faceTrackerPromise.catch(() => { faceTrackerPromise = null; }); // 실패하면 다음에 다시 시도
  return faceTrackerPromise;
}

async function createFaceTracker(delegate) {
  const { FaceLandmarker, FilesetResolver } = await import(FACE_LIB_URL + "/vision_bundle.mjs");
  const files = await FilesetResolver.forVisionTasks(FACE_LIB_URL + "/wasm");
  return FaceLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate },
    runningMode: "VIDEO",
    numFaces: 1,
    minFaceDetectionConfidence: 0.3, // 기본값(0.5)보다 너그럽게 찾아요
    minFacePresenceConfidence: 0.3,
    minTrackingConfidence: 0.3,
  });
}

// 어떤 기기에서는 GPU가 오류 없이 "얼굴 없음"만 돌려줘요. 그럴 때 CPU로 바꿔요 (한 번만)
async function switchToCpu() {
  if (triedCpu) return;
  triedCpu = true;
  console.warn("얼굴을 찾지 못해서 GPU 대신 CPU로 다시 시도해요.");
  try {
    const old = faceTracker;
    faceTracker = await createFaceTracker("CPU");
    old.close();
  } catch (error) {
    console.warn("CPU로 바꾸지 못했어요:", error);
  }
}

// 헬멧을 새로 쓸 때 이전 얼굴 위치를 잊어요
function resetHelmet() {
  lastPose = null;
  helmetOnTime = null;
  searchStart = null;
  faceFound = false;
  helmetGuided = false;
}

// 헬멧을 씌울 위치를 정해요. 씌울 곳이 없으면 null
// 얼굴을 한 번도 못 찾으면 → CPU로 바꿔 보고 → 그래도 안 되면 가운데 원에 씌워서 체험이 멈추지 않게 해요
function findHelmetPose(canvas) {
  const now = performance.now();
  if (searchStart === null) searchStart = now;

  const pose = findFacePose(canvas);
  if (pose) faceFound = true;
  helmetGuided = false;
  if (pose || faceFound) return pose; // 찾았던 얼굴이 사라진 것은 정말 화면에서 벗어난 거예요

  if (now - searchStart > FACE_CPU_MS) switchToCpu();
  if (now - searchStart < FACE_GUIDE_MS) return null;
  helmetGuided = true;
  return GUIDE_POSE;
}

// 카메라 그림에서 얼굴의 위치·크기·기울기를 찾아요. 얼굴이 없으면 null
function findFacePose(canvas) {
  const now = performance.now();
  lastFaceTime = Math.max(lastFaceTime + 1, now);
  let face = null;
  try {
    face = faceTracker.detectForVideo(canvas, lastFaceTime).faceLandmarks[0];
  } catch (error) {
    console.warn("얼굴 찾기 오류:", error); // 오류가 나도 화면이 멈추지 않게 "얼굴 없음"으로 봐요
  }

  if (!face) {
    if (lastPose && now - lastPoseTime < FACE_KEEP_MS) return lastPose;
    if (lastPose) helmetOnTime = null; // 얼굴이 돌아오면 헬멧이 다시 내려와요
    lastPose = null;
    return null;
  }

  // 얼굴의 기준점: 이마 위(10), 턱 끝(152), 양 볼 끝(234, 454), 코끝(1)
  const at = (i) => ({ x: face[i].x * canvas.width, y: face[i].y * canvas.height });
  const top = at(10), chin = at(152), left = at(234), right = at(454), nose = at(1);

  const height = Math.hypot(top.x - chin.x, top.y - chin.y);
  const up = { x: (top.x - chin.x) / height, y: (top.y - chin.y) / height };
  const side = { x: -up.y, y: up.x };
  const middle = { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 };
  const lift = (top.x - middle.x) * up.x + (top.y - middle.y) * up.y;

  // 고개를 옆으로 돌리면 얼굴 폭이 좁아 보여서, 얼굴 길이로 최소 폭을 정해 둬요
  const width = Math.max(Math.hypot(right.x - left.x, right.y - left.y), height * 0.72);
  const turn = ((nose.x - middle.x) * side.x + (nose.y - middle.y) * side.y) / (width / 2);

  const found = {
    x: (middle.x + up.x * lift) / canvas.width,
    y: (middle.y + up.y * lift) / canvas.height,
    width: width / canvas.width,
    chin: height / width,
    sideX: side.x,
    sideY: side.y,
    turn: Math.max(-1, Math.min(1, turn)),
  };

  // 떨림을 줄이려고 이전 위치와 섞어요
  if (lastPose) {
    for (const key in found) found[key] = lastPose[key] + (found[key] - lastPose[key]) * 0.6;
  }
  lastPose = found;
  lastPoseTime = now;
  return found;
}

// 투명한 그림판(layer)에 헬멧을 그려요. pose가 null이면 지우기만 해요
function paintHelmet(layer, pose) {
  if (!layer) return;
  const ctx = layer.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, layer.width, layer.height);
  if (!pose) return;

  const now = performance.now();
  if (helmetOnTime === null) helmetOnTime = now;
  const progress = Math.min(1, (now - helmetOnTime) / HELMET_DROP_MS);
  const drop = Math.pow(1 - progress, 3); // 1(위에 떠 있음) → 0(머리에 닿음)

  // 여기부터는 "얼굴 폭 = 1" 크기로 그려요. (0, 0)은 이마 맨 위예요
  const size = pose.width * layer.width;
  ctx.translate(pose.x * layer.width, pose.y * layer.height);
  ctx.rotate(Math.atan2(pose.sideY, pose.sideX));
  ctx.scale(size, size);
  ctx.translate(0, 0.09 - drop * 0.9); // 이마를 덮도록 조금 내려 써요
  ctx.globalAlpha = Math.min(1, progress * 2);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const shift = pose.turn * 0.16; // 고개를 돌린 쪽으로 무늬를 옮겨서 입체처럼 보이게

  // 턱끈
  ctx.strokeStyle = "#26302C";
  ctx.lineWidth = 0.035;
  ctx.beginPath();
  ctx.moveTo(-0.57, 0.16);
  ctx.bezierCurveTo(-0.55, pose.chin * 0.65, -0.36, pose.chin * 0.97, shift * 0.6, pose.chin - 0.05);
  ctx.bezierCurveTo(0.36, pose.chin * 0.97, 0.55, pose.chin * 0.65, 0.57, 0.16);
  ctx.stroke();

  // 헬멧 몸통
  const shell = new Path2D(
    "M-0.69 0.2 C-0.78 -0.42 -0.46 -0.8 0 -0.8 C0.46 -0.8 0.78 -0.42 0.69 0.2 " +
    "C0.5 0.04 0.28 -0.01 0 -0.01 C-0.28 -0.01 -0.5 0.04 -0.69 0.2 Z"
  );
  const color = ctx.createRadialGradient(-0.22, -0.55, 0.05, 0, -0.25, 0.95);
  color.addColorStop(0, "#FF9A5A");
  color.addColorStop(0.45, "#F26B1D");
  color.addColorStop(1, "#A9420A");
  ctx.save();
  ctx.shadowColor = "rgba(0, 0, 0, 0.4)";
  ctx.shadowBlur = size * 0.06;
  ctx.shadowOffsetY = size * 0.03;
  ctx.fillStyle = color;
  ctx.fill(shell);
  ctx.restore();

  // 몸통 안쪽에만 그리는 무늬
  ctx.save();
  ctx.clip(shell);
  ctx.fillStyle = "#3A1B0B"; // 바람 구멍
  [[0, -0.5, 0], [-0.27, -0.44, -0.24], [0.27, -0.44, 0.24]].forEach(([x, y, tilt]) => {
    ctx.save();
    ctx.translate(x + shift, y);
    ctx.rotate(tilt);
    ctx.beginPath();
    ctx.ellipse(0, 0, 0.05, 0.16, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  });
  ctx.strokeStyle = "rgba(255, 255, 255, 0.9)"; // 흰 띠
  ctx.lineWidth = 0.045;
  ctx.beginPath();
  ctx.moveTo(-0.8, 0.02);
  ctx.quadraticCurveTo(shift, -0.34, 0.8, 0.02);
  ctx.stroke();
  ctx.strokeStyle = "rgba(255, 255, 255, 0.35)"; // 빛 반사
  ctx.lineWidth = 0.06;
  ctx.beginPath();
  ctx.moveTo(-0.56, -0.26);
  ctx.quadraticCurveTo(-0.5, -0.56, -0.24, -0.69);
  ctx.stroke();
  ctx.restore();

  // 아래 테두리
  ctx.strokeStyle = "#26302C";
  ctx.lineWidth = 0.055;
  ctx.beginPath();
  ctx.moveTo(-0.69, 0.2);
  ctx.bezierCurveTo(-0.5, 0.04, -0.28, -0.01, 0, -0.01);
  ctx.bezierCurveTo(0.28, -0.01, 0.5, 0.04, 0.69, 0.2);
  ctx.stroke();
}
