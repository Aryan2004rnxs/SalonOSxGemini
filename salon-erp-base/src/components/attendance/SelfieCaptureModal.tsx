import React, { useRef, useState } from 'react';

interface SelfieCaptureModalProps {
  onCapture: (photoBlob: Blob) => void;
  onCancel: () => void;
}

export const SelfieCaptureModal: React.FC<SelfieCaptureModalProps> = ({
  onCapture,
  onCancel,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [cameraActive, setCameraActive] = useState<boolean>(false);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  const [photoBlob, setPhotoBlob] = useState<Blob | null>(null);

  const startCamera = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        setCameraActive(true);
      }
    } catch (err) {
      alert('Unable to access camera. Please allow camera permissions or upload a selfie file.');
    }
  };

  const stopCamera = () => {
    if (videoRef.current && videoRef.current.srcObject) {
      const stream = videoRef.current.srcObject as MediaStream;
      stream.getTracks().forEach((track) => track.stop());
      videoRef.current.srcObject = null;
      setCameraActive(false);
    }
  };

  const capturePhoto = () => {
    if (!videoRef.current || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const video = videoRef.current;
    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 480;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (blob) {
          setPhotoBlob(blob);
          setPhotoPreview(canvas.toDataURL('image/jpeg'));
          stopCamera();
        }
      }, 'image/jpeg', 0.85);
    }
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setPhotoBlob(file);
      setPhotoPreview(URL.createObjectURL(file));
      stopCamera();
    }
  };

  const handleConfirm = () => {
    if (photoBlob) {
      onCapture(photoBlob);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
        <div className="flex items-center justify-between border-b border-gray-100 pb-3">
          <h3 className="text-lg font-bold text-gray-900">Selfie Verification Required</h3>
          <button onClick={() => { stopCamera(); onCancel(); }} className="text-gray-400 hover:text-gray-600">✕</button>
        </div>

        <div className="relative bg-gray-900 rounded-xl overflow-hidden min-h-[240px] flex items-center justify-center">
          {photoPreview ? (
            <img src={photoPreview} alt="Selfie preview" className="w-full h-full object-cover max-h-[300px]" />
          ) : (
            <video ref={videoRef} autoPlay playsInline className="w-full h-full object-cover max-h-[300px]" />
          )}
          <canvas ref={canvasRef} className="hidden" />

          {!cameraActive && !photoPreview && (
            <button
              onClick={startCamera}
              className="px-4 py-2.5 bg-emerald-600 text-white font-semibold text-xs rounded-xl shadow-md hover:bg-emerald-700"
            >
              Start Camera
            </button>
          )}
        </div>

        <div className="flex flex-col gap-2">
          {cameraActive && (
            <button
              onClick={capturePhoto}
              className="w-full py-2.5 bg-emerald-600 text-white font-bold text-sm rounded-xl shadow-sm hover:bg-emerald-700"
            >
              Take Photo
            </button>
          )}

          {!photoPreview && (
            <label className="w-full text-center py-2 border border-gray-300 rounded-xl text-xs font-semibold text-gray-700 cursor-pointer hover:bg-gray-50">
              Upload Photo File
              <input type="file" accept="image/*" capture="user" onChange={handleFileUpload} className="hidden" />
            </label>
          )}

          {photoPreview && (
            <div className="flex gap-2">
              <button
                onClick={() => { setPhotoPreview(null); setPhotoBlob(null); startCamera(); }}
                className="w-1/2 py-2 border border-gray-300 text-gray-700 font-semibold text-xs rounded-xl"
              >
                Retake
              </button>
              <button
                onClick={handleConfirm}
                className="w-1/2 py-2 bg-emerald-600 text-white font-semibold text-xs rounded-xl hover:bg-emerald-700"
              >
                Confirm Photo
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
