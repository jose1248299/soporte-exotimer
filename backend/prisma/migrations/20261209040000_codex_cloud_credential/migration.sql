CREATE TABLE "CodexCloudCredential" (
    "id" TEXT NOT NULL,
    "ciphertext" TEXT NOT NULL,
    "leaseOwner" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CodexCloudCredential_pkey" PRIMARY KEY ("id")
);
